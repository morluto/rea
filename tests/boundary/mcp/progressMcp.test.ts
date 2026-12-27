import { InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";

import type { AnalysisOperationPort } from "../../../src/ports/AnalysisProvider.js";
import { FUNCTION_COMPARISON_EXAMPLE } from "../../../src/contracts/functionComparisonExample.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { err, ok } from "../../../src/domain/result.js";
import { createServer } from "../../../src/server/createServer.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { observed } from "../../fixtures/analysisExecution.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import {
  createBinarySessionTargets,
  createTestBinarySession,
} from "../../fixtures/binarySession.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { createSchemaClient as testClient } from "../../support/mcp/mcpFixture.js";

it.each(["current_address", "analyze_function"] as const)(
  "reports failed when %s completes analysis but its response cannot be delivered",
  async (name) => {
    const analysis: AnalysisOperationPort = {
      execute: async (operation, _parameters, options) => {
        await options?.progress?.report({
          phase: "native",
          completed: 1,
          total: 1,
          message: "observation complete",
          terminal: true,
        });
        return observed(
          operation === "analyze_function"
            ? FUNCTION_COMPARISON_EXAMPLE.left.normalized_result
            : "0x1000",
        );
      },
    };
    const server = createServer(
      { kind: "fixed", analysis },
      { delivery: new ToolResultDelivery(1024) },
    );
    const client = testClient("delivery-progress-test");
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const messages: Array<string | undefined> = [];
    await withVerifierCleanup(async () => {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool(
        {
          name,
          arguments:
            name === "analyze_function"
              ? { procedure: "main", detail: "complete" }
              : {},
        },
        { onprogress: ({ message }) => messages.push(message) },
      );
      expect(response.isError).toBe(true);
      expect(messages).toContain("native: observation complete");
      expect(messages.at(-1)).toBe(`${name}: failed`);
    }, [() => client.close(), () => server.close()]);
  },
);

it("releases admission when cancellation arrives during a pending progress write", async () => {
  const name = "current_address";
  const execute = vi.fn<AnalysisOperationPort["execute"]>(async (operation) =>
    observed(operation === "health" ? null : "0x1000"),
  );
  const close = vi.fn(async () => ok(null));
  const session = createTestBinarySession(() => ({ execute, close }));
  const { client } = await createApplicationMcpHarness({ session });
  const [path] = await createBinarySessionTargets();
  const open = async () => {
    const opened = await client.callTool({
      name: "open_binary",
      arguments: { path },
    });
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
  };
  await open();
  const held = observeToolCall(name, {
    kind: "progress",
    matches: (message) => message === `${name}: started`,
  });
  const controller = new AbortController();
  const reason = new Error("cancel before the progress write completes");
  const serverSide = new Promise<never>(() => undefined);
  const request = client.callTool(
    { name, arguments: {} },
    { signal: controller.signal, onprogress: () => undefined },
  );
  const outcome = request.catch((cause: unknown) => cause);
  try {
    await held.reached(request, "initial progress write");
    controller.abort(reason);
    await held.cancelled(serverSide, "client cancellation");
    expect(await outcome).toMatchObject({
      message: expect.stringContaining(reason.message),
    });
    await held.settled(serverSide, "cancelled progress handler settlement");
    expect(execute.mock.calls.map(([operation]) => operation)).not.toContain(
      name,
    );
    expect(held.replies).toEqual([]);
    await expect(session.close()).resolves.toMatchObject({ ok: true });
    expect(close).toHaveBeenCalledOnce();
  } finally {
    held.restore();
    controller.abort();
    await outcome;
  }

  await open();
  const next = await client.callTool({ name, arguments: {} });
  expect(next.isError).not.toBe(true);
  expect(execute.mock.calls.map(([operation]) => operation)).toContain(name);
});

describe("ordinary MCP progress and cancellation", () => {
  it("advances MCP progress when provider waiting does not advance completed work", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    onTestFinished(() => {
      clock.mockRestore();
    });
    const analysis: AnalysisOperationPort = {
      execute: async (_operation, _parameters, options) => {
        for (const message of ["import pending", "analysis pending"]) {
          now += 120;
          await options?.progress?.report({
            phase: "ghidra_startup",
            completed: 0,
            total: null,
            message,
          });
        }
        return observed("0x1000");
      },
    };
    const server = createServer({ kind: "fixed", analysis });
    const client = testClient("progress-test");
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const progress: {
      progress: number;
      total?: number | undefined;
      message?: string | undefined;
    }[] = [];
    await withVerifierCleanup(async () => {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool(
        { name: "current_address", arguments: {} },
        { onprogress: (update) => progress.push(update) },
      );

      expect(result.isError).not.toBe(true);
      expect(progress.map(({ message }) => message)).toEqual([
        "current_address: started",
        "ghidra_startup: import pending",
        "ghidra_startup: analysis pending",
        "current_address: completed",
      ]);
      progress.forEach((update, index) => {
        expect(update.progress).toBeGreaterThan(
          progress[index - 1]?.progress ?? 0,
        );
        expect(update.total).toBeUndefined();
      });
    }, [() => client.close(), () => server.close()]);
  });

  it("propagates client cancellation to the active provider request", async () => {
    let providerObservedCancellation = false;
    let providerWasStarted = false;
    let markProviderFinished!: () => void;
    const providerFinished = new Promise<void>((resolve) => {
      markProviderFinished = resolve;
    });
    const providerRequest = phaseGate();
    const analysis: AnalysisOperationPort = {
      execute: async (operation, _parameters, options) => {
        const onAbort = () => {
          providerObservedCancellation = true;
          providerRequest.release();
        };
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        providerWasStarted = true;
        try {
          await providerRequest.hold();
          return err(new AnalysisCancelledError(operation));
        } finally {
          options?.signal?.removeEventListener("abort", onAbort);
          markProviderFinished();
        }
      },
    };
    const server = createServer({ kind: "fixed", analysis });
    const client = testClient("cancellation-test");
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const controller = new AbortController();
    await withVerifierCleanup(async () => {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const request = client.callTool(
        { name: "current_address", arguments: {} },
        { signal: controller.signal },
      );
      await providerRequest.reached(request, "provider request");
      controller.abort();
      await expect(request).rejects.toThrow(/abort/iu);
      await expect.poll(() => providerObservedCancellation).toBe(true);
    }, [
      async () => {
        providerRequest.release();
        if (providerWasStarted) await providerFinished;
      },
      () => client.close(),
      () => server.close(),
    ]);
  });
});
