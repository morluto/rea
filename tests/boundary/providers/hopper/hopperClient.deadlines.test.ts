import { describe, expect, it } from "vitest";
import { access } from "node:fs/promises";
import { projectAnalysisError } from "../../../../src/domain/analysisErrorProjection.js";

import {
  HopperFixtureLauncher,
  startHopperFixtureClient,
} from "./hopperClient.fixture.js";
import { waitFor } from "../../../support/testWait.js";

describe("HopperClient request deadlines", () => {
  it("propagates deadlines through the socket client and accepts late replies safely", async () => {
    const launcher = new HopperFixtureLauncher();
    const client = await startHopperFixtureClient(launcher);
    const pending = client.callTool(
      "echo",
      { gate: "deadline" },
      { timeoutMs: 100 },
    );
    const request = await launcher.waitForRequest("echo", "deadline");
    try {
      const result = await pending;
      if (result.ok) throw new Error("Expected the sent request to time out");
      expect(result.error._tag).toBe("HopperTimeoutError");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "provider_timeout",
        category: "timeout",
        retryable: false,
        retry_class: "unknown_outcome",
        details: {
          stage: "analysis",
          operation: "echo",
          request_id: request.id,
          timeout_ms: 100,
          provider_state: "busy",
          retry_action: "wait",
          outcome: "unknown",
        },
      });
      expect(client.requestActivity()).toMatchObject({
        callerState: "timed_out",
        operation: "echo",
      });
    } finally {
      await launcher.release(request);
      await pending;
    }
    await expect(
      client.callTool("echo", { value: "alive" }, { timeoutMs: 1000 }),
    ).resolves.toEqual({
      ok: true,
      value: { value: "alive" },
    });
    expect(
      launcher.requests.filter(({ params }) => params?.gate === "deadline"),
    ).toEqual([request]);
    expect(client.requestActivity()).toBeNull();
  });

  it("never transmits a request whose deadline expired in the FIFO", async () => {
    const launcher = new HopperFixtureLauncher();
    const client = await startHopperFixtureClient(launcher);
    const active = client.callTool("echo", { gate: "hold-active" });
    const request = await launcher.waitForRequest("echo", "hold-active");
    try {
      const expired = await client.callTool(
        "echo",
        { value: "expired" },
        { timeoutMs: 25 },
      );
      if (expired.ok)
        throw new Error("Expected the queued request to time out");
      expect(expired.error._tag).toBe("HopperTimeoutError");
      expect(projectAnalysisError(expired.error)).toMatchObject({
        code: "provider_timeout",
        retryable: true,
        retry_class: "same_call",
        details: {
          provider_state: "not_started",
          retry_action: "retry",
          timeout_ms: 25,
        },
      });
      expect(
        launcher.requests.some(({ params }) => params?.value === "expired"),
      ).toBe(false);
    } finally {
      await launcher.release(request);
      await active;
    }
    await expect(client.callTool("echo", { value: "next" })).resolves.toEqual({
      ok: true,
      value: { value: "next" },
    });
    expect(
      launcher.requests.some(({ params }) => params?.value === "expired"),
    ).toBe(false);
  });

  it("closes and releases pending callers and private resources after an active timeout", async () => {
    const launcher = new HopperFixtureLauncher();
    const client = await startHopperFixtureClient(launcher);
    const pending = client.callTool(
      "echo",
      { gate: "timeout-close" },
      { timeoutMs: 100 },
    );
    await launcher.waitForRequest("echo", "timeout-close");
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { _tag: "HopperTimeoutError" },
    });
    const queued = client.callTool(
      "echo",
      { value: "queued" },
      { timeoutMs: 1000 },
    );
    await waitFor(() =>
      expect(client.requestActivity()?.queuedRequests).toBe(1),
    );
    await client.close();
    await expect(queued).resolves.toMatchObject({
      ok: false,
      error: { _tag: "HopperProcessError" },
    });
    expect(client.requestActivity()).toBeNull();
    for (const directory of launcher.directories)
      await expect(access(directory)).rejects.toBeDefined();
    expect(
      launcher.processes.every(
        (child) => child.exitCode !== null || child.signalCode !== null,
      ),
    ).toBe(true);
  });
});

it("does not send a mutation after its synchronous progress observer consumes the deadline", async () => {
  const launcher = new HopperFixtureLauncher();
  const client = await startHopperFixtureClient(launcher);
  const result = await client.callTool(
    "set_comment",
    { comment: "must not reach the native boundary" },
    {
      timeoutMs: 10,
      progress: {
        report: () => {
          const started = performance.now();
          while (performance.now() - started < 30) {
            // Exercise an observer delaying dispatch of the actual deadline timer.
          }
          return Promise.resolve();
        },
      },
    },
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "HopperTimeoutError",
      operation: "set_comment",
      providerState: "not_started",
    },
  });
  await expect(
    client.callTool("echo", { value: "recovered" }),
  ).resolves.toEqual({
    ok: true,
    value: { value: "recovered" },
  });
  expect(launcher.requests.some(({ method }) => method === "set_comment")).toBe(
    false,
  );
  expect(client.requestActivity()).toBeNull();
});
