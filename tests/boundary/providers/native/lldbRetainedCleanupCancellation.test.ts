import { EventEmitter } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { PassThrough } from "node:stream";

import { expect, it, vi } from "vitest";

import { AnalysisCancelledError } from "../../../../src/domain/analysisErrorCore.js";
import { nativeCallObservationInputSchema } from "../../../../src/domain/native/nativeCallObservation.js";
import { ProviderCleanupError } from "../../../../src/domain/providerCleanupError.js";
import { err, ok } from "../../../../src/domain/result.js";
import { LldbCallTracer } from "../../../../src/native/LldbCallTracer.js";
import { NativeCommandFailure } from "../../../../src/providers/NativeCommandRunner.js";
import * as processBoundary from "../../../../src/process/ProviderProcess.js";
import {
  phaseGate,
  type PhaseGate,
} from "../../../support/lifecycleHarness.js";
import { waitFor } from "../../../support/testWait.js";

const tool = {
  invocationPath: "/usr/bin/true",
  resolvedPath: "/usr/bin/true",
  sha256: "b".repeat(64),
};
const request = {
  executable: "/fixture",
  architecture: "arm64" as const,
  expectedSha256: "a".repeat(64),
  input: nativeCallObservationInputSchema.parse({
    breakpoints: [{ kind: "function", name: "main" }],
  }),
};

const gatedSupervisor = (gate: PhaseGate) => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: 0,
    signalCode: null,
    kill: () => true,
  });
  const supervisor = new processBoundary.ProviderProcessSupervisor({
    process: child,
    ownsProcessLifetime: true,
    ownership: {
      runId: "controlled-lldb-cleanup",
      leaderPid: 46000,
      processGroupId: 46000,
      expectedParentPid: process.pid,
    },
    cleanup: async () => {
      await gate.hold(undefined);
      return { cleaned: true, signaled: false };
    },
  });
  const release = () => {
    supervisor.dispose();
    child.stdout.destroy();
    child.stderr.destroy();
  };
  return { supervisor, release };
};

it("cancels a trace waiting for retained resolver cleanup", async () => {
  const gate = phaseGate();
  const { supervisor, release } = gatedSupervisor(gate);
  const marker = new ProviderCleanupError(
    "native-macos",
    ["owned-resolver-process"],
    { reason: "controlled incomplete stop" },
  );
  const resolver = vi.fn(async () =>
    err(
      new NativeCommandFailure(
        "lldb",
        "io",
        null,
        { cleanupOwner: supervisor, cleanupMarker: marker },
        null,
        "controlled incomplete stop",
        ["owned-resolver-process"],
      ),
    ),
  );
  const tracer = new LldbCallTracer({}, undefined, resolver);
  const controller = new AbortController();
  const reason = { caller: "cancel trace waiting for resolver cleanup" };
  let running: ReturnType<LldbCallTracer["trace"]> | undefined;
  try {
    const first = await tracer.trace(request);
    if (first.ok) throw new Error("Expected retained resolver cleanup");
    expect(first.error.cleanupIncomplete).toBe(true);
    expect(marker.cleanupIncomplete).toBe(true);
    running = tracer.trace(request, controller.signal);
    await gate.reached(running, "retained resolver cleanup retry");
    controller.abort(reason);
    const outcome = await Promise.race([
      running,
      nextTurn(
        "trace stayed blocked behind retained resolver cleanup" as const,
      ),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
    expect(outcome.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      cause: reason,
      cleanupIncomplete: false,
    });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(marker.cleanupIncomplete).toBe(true);
    expect(first.error.cleanupIncomplete).toBe(true);
    gate.release();
    await waitFor(() => expect(marker.cleanupIncomplete).toBe(false));
    expect(first.error.cleanupIncomplete).toBe(false);
    expect((await tracer.close()).ok).toBe(true);
  } finally {
    controller.abort(reason);
    gate.release();
    await running;
    release();
    await tracer.close();
  }
});

it("cancels a trace waiting for retained pending cleanup", async () => {
  const gate = phaseGate();
  const { supervisor, release } = gatedSupervisor(gate);
  const launch = vi.fn(async () => ({
    kind: "exited" as const,
    targetLaunched: false,
    exitCode: 0,
    output: "",
    targetIdentity: undefined,
    cleanupFailure: "controlled incomplete stop",
    cleanupOwner: supervisor,
  }));
  const tracer = new LldbCallTracer({}, launch, async () => ok(tool));
  const controller = new AbortController();
  const reason = { caller: "cancel trace waiting for pending cleanup" };
  let running: ReturnType<LldbCallTracer["trace"]> | undefined;
  try {
    const first = await tracer.trace(request);
    if (first.ok) throw new Error("Expected retained pending cleanup");
    expect(first.error.cleanupIncomplete).toBe(true);
    running = tracer.trace(request, controller.signal);
    await gate.reached(running, "retained pending cleanup retry");
    controller.abort(reason);
    const outcome = await Promise.race([
      running,
      nextTurn("trace stayed blocked behind retained pending cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
    expect(outcome.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      cause: reason,
      cleanupIncomplete: false,
    });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(first.error.cleanupIncomplete).toBe(true);
    gate.release();
    await waitFor(() => expect(first.error.cleanupIncomplete).toBe(false));
    expect(launch).toHaveBeenCalledTimes(1);
    expect((await tracer.close()).ok).toBe(true);
  } finally {
    controller.abort(reason);
    gate.release();
    await running;
    release();
    await tracer.close();
  }
});
