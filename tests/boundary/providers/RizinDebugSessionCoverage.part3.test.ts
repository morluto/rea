import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { evidenceSchema } from "../../../src/domain/evidence.js";
import { stopOwnedDebuggerProcess } from "../../../src/process/ownedDebuggerSession.js";
import * as frames from "../../../src/rizin/RizinDebugFrames.js";
import { rizinTestInferiorTty } from "./RizinTestInferiorTty.js";
import {
  createRizinCoverageHarness,
  createInjectedProcess,
} from "./RizinDebugSessionCoverage.fixtures.js";

const { cleanup, startInjected, createManager } = createRizinCoverageHarness();
afterEach(cleanup);

it.skipIf(process.platform === "win32")(
  "times out when an active command produces no frame",
  async () => {
    const injected = createInjectedProcess();
    const { manager, started } = await startInjected(
      injected.spawnProcess,
      {
        stopProcess: async () => ({
          status: "stopped",
          inferior: { state: "none_observed" },
        }),
      },
      { REA_DEBUGGER_COMMAND_DEADLINE_MS: "10" },
    );
    if (!started.ok) throw started.error;
    const result = await manager.execute(started.value.session_id, "wait");
    if (!result.ok) throw result.error;
    expect(result.value.result.completion_status).toBe("unknown");
    expect(result.value.evidence.raw_result).toBeNull();
    expect(result.value.evidence.normalized_result).toEqual(
      result.value.result,
    );
    expect(result.value.evidence.parameters).toMatchObject({
      session_id: started.value.session_id,
      command: "wait",
      inferior_tty: await rizinTestInferiorTty(),
      launch_provenance: {
        caller_selected_path: "/tmp/injected",
        resolved_path: "/tmp/injected",
      },
    });
    expect(result.value.evidence.limitations).toEqual([
      expect.stringMatching(
        /session target is the launch file.*do not rebind/iu,
      ),
      expect.stringMatching(/launch file could not be hashed.*unknown/iu),
      expect.stringMatching(
        /timed out.*10 ms.*REA_DEBUGGER_COMMAND_DEADLINE_MS.*partial.*completion is unknown/iu,
      ),
      expect.stringMatching(/session.*stopped.*output correlation/iu),
      expect.stringMatching(/unrestricted.*shell.*network.*mutate/iu),
      expect.stringMatching(
        /incomplete completion.marker prefix.*diagnostics/iu,
      ),
      expect.stringMatching(
        /launch provenance.*does not establish.*current target/iu,
      ),
    ]);
  },
);

it.skipIf(process.platform === "win32")(
  "preserves frame separators in partial output when a command times out",
  async () => {
    const injected = createInjectedProcess({
      onWrite: (_text, control) => {
        control.output("first frame\0second frame\0");
      },
    });
    const { manager, started } = await startInjected(
      injected.spawnProcess,
      {
        stopProcess: async () => ({
          status: "stopped",
          inferior: { state: "none_observed" },
        }),
      },
      { REA_DEBUGGER_COMMAND_DEADLINE_MS: "1000" },
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const result = await manager.execute(started.value.session_id, "wait");

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.result.output).toBe("first frame\nsecond frame");
      expect(result.value.result.completion_status).toBe("unknown");
    }
  },
);

it.skipIf(process.platform === "win32")(
  "keeps completion unknown when a queued marker reaches an expired deadline",
  async () => {
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        const marker = /!echo (.+)\n/u.exec(text)?.[1];
        if (marker !== undefined)
          control.output(`first frame\0second frame\0${marker}\0`);
      },
    });
    const { manager, started } = await startInjected(
      injected.spawnProcess,
      {},
      { REA_DEBUGGER_COMMAND_DEADLINE_MS: "1000" },
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    // The command deadline is monotonic: it starts on the first reading and
    // expires on the fourth, while the marker frame is still queued.
    const clock = vi.spyOn(performance, "now");
    clock
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(100)
      .mockReturnValue(1100);
    let result;
    try {
      result = await manager.execute(started.value.session_id, "wait");
    } finally {
      clock.mockRestore();
    }

    expect(result.ok).toBe(true);
    if (result.ok) {
      // The completion marker is still queued when the deadline expires.
      expect(result.value.result.output).toBe("first frame\nsecond frame");
      expect(result.value.result.completion_status).toBe("unknown");
      expect(result.value.result.output_truncated).toBe(true);
      expect(result.value.evidence.normalized_result).toEqual(
        result.value.result,
      );
    }
  },
);

it.skipIf(process.platform === "win32")(
  "does not convert an unexpected frame waiter error into a timeout",
  async () => {
    const injected = createInjectedProcess({
      onWrite: (_text, control) => {
        setImmediate(() => control.stdinError());
      },
    });
    const { manager, started } = await startInjected(
      injected.spawnProcess,
      {
        stopProcess: async () => ({
          status: "stopped",
          inferior: { state: "none_observed" },
        }),
      },
      { REA_DEBUGGER_COMMAND_DEADLINE_MS: "100" },
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const result = await manager.execute(started.value.session_id, "wait");

    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error.message).toContain("Rizin stdin stream failed");
  },
);

it.skipIf(process.platform === "win32")(
  "records the final cleanup outcome in saved partial evidence after a protocol failure",
  async () => {
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        if (!text.startsWith("dr\n")) return;
        control.output("partial-output\0");
        // The stdin failure lands after the partial frame, so the command
        // fails with partial output and a protocol error already set.
        setImmediate(() => control.stdinError());
      },
    });
    const { manager, started } = await startInjected(injected.spawnProcess, {
      // The real stop must run: the fake no-inferior stop never detaches,
      // so it can never declare detach unavailable.
      stopProcess: stopOwnedDebuggerProcess,
    });
    if (!started.ok) throw started.error;

    const result = await manager.execute(started.value.session_id, "dr");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.partialObservation).toMatchObject({
        normalized_result: {
          output: expect.stringContaining("partial-output"),
        },
      });
      const partialEvidence = evidenceSchema.parse(
        result.error.partialObservation,
      );
      // Cleanup cannot resynchronize (stdin failed), so the owned process
      // is terminated without a verified detach. The saved Evidence must
      // say so; before the fix it was built before cleanup and omitted this.
      expect(partialEvidence.limitations.join(" ")).toMatch(
        /terminated without a verified inferior detach.*resynchroniz/iu,
      );
    }
    expect(manager.status(started.value.session_id)?.state).toBe("closed");
  },
);

it.skipIf(process.platform === "win32")(
  "surfaces the unknown target state when startup fails with an unavailable detach",
  async () => {
    const injected = createInjectedProcess({
      startup: (control) => {
        control.output(Buffer.from([0]));
        // The stdin failure lands after the startup frame, so startup
        // fails with a protocol error already set.
        setImmediate(() => control.stdinError());
      },
    });
    const { manager, started } = await startInjected(injected.spawnProcess, {
      // The real stop must run: the fake no-inferior stop never detaches,
      // so it can never declare detach unavailable.
      stopProcess: stopOwnedDebuggerProcess,
    });

    expect(started.ok).toBe(false);
    if (!started.ok)
      // The session is removed after the stop, so the caller only learns
      // the target may still be running from this message.
      expect(started.error.message).toMatch(
        /terminated without a verified inferior detach.*resynchroniz/iu,
      );
  },
);

it.skipIf(process.platform === "win32")(
  "keeps the unknown target state when cancelled startup has an unavailable detach",
  async () => {
    const reason = { stage: "startup protocol failure" };
    const controller = new AbortController();
    const injected = createInjectedProcess({
      startup: (control) => {
        control.output(Buffer.from([0]));
        // Both land after the startup frame, so cancellation takes
        // precedence over a protocol error that is already set.
        setImmediate(() => {
          control.stdinError();
          controller.abort(reason);
        });
      },
    });
    const manager = createManager(
      { REA_RIZIN_COMMAND: "injected-rizin" },
      {
        spawnProcess: injected.spawnProcess,
        // The fake no-inferior stop never declares detach unavailable.
        stopProcess: stopOwnedDebuggerProcess,
      },
    );

    const started = await manager.start(
      { path: "/tmp/injected", inferior_tty: await rizinTestInferiorTty() },
      controller.signal,
    );

    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.error).toBeInstanceOf(AnalysisCancelledError);
    expect(started.error.cause).toBe(reason);
    expect(started.error.cleanupIncomplete).toBe(false);
    // The registry rebinds the caller's reason over the provider's
    // cancellation, so read the retained failure as a caller receives it.
    expect(projectAnalysisError(started.error)).toMatchObject({
      code: "cancelled",
      details: {
        secondary_failures: [
          {
            code: "capability_unavailable",
            details: {
              reason: expect.stringMatching(
                /terminated without a verified inferior detach.*resynchroniz/iu,
              ),
              diagnostics: { session_stop: "input-stream-failure" },
            },
          },
        ],
      },
    });
  },
);

it.skipIf(process.platform === "win32")(
  "cancels a command after capturing its completion frame",
  async () => {
    const reason = { stage: "completion frame captured" };
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        const marker = /!echo (.+)\n/u.exec(text)?.[1];
        if (marker !== undefined)
          control.output(Buffer.from(`registers${marker}\0`));
      },
    });
    const { manager, started } = await startInjected(injected.spawnProcess, {
      stopProcess: async () => ({
        status: "stopped",
        inferior: { state: "none_observed" },
      }),
    });
    if (!started.ok) throw started.error;
    const controller = new AbortController();
    const wait = frames.waitForCommandFrames;
    const spy = vi.spyOn(frames, "waitForCommandFrames");
    let captured: string | undefined;
    spy.mockImplementationOnce(async (...args) => {
      const result = await wait(...args);
      if (result.ok) {
        captured = result.value.output;
        controller.abort(reason);
      }
      return result;
    });
    const result = await manager
      .execute(started.value.session_id, "dr", controller.signal)
      .finally(() => spy.mockRestore());
    expect(captured).toBe("registers");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
    expect(result.error.capturedOutput?.stdout).toBe("registers");
    expect(result.error.partialObservation).toMatchObject({
      parameters: { session_id: started.value.session_id, command: "dr" },
      normalized_result: { output: "registers", completion_status: "complete" },
      raw_result: null,
    });
    expect(manager.status(started.value.session_id)?.state).toBe("closed");
  },
);

it.skipIf(process.platform === "win32")(
  "handles cancellation observed immediately after installing the frame waiter",
  async () => {
    const injected = createInjectedProcess();
    const { manager, started } = await startInjected(injected.spawnProcess, {
      stopProcess: async () => ({
        status: "stopped",
        inferior: { state: "none_observed" },
      }),
    });
    if (!started.ok) throw started.error;
    const reason = { stage: "frame waiter installation" };
    const controller = new AbortController();
    const wait = frames.waitForCommandFrames;
    const spy = vi.spyOn(frames, "waitForCommandFrames");
    let installed = false;
    spy.mockImplementationOnce((...args) => {
      const session = args[0];
      const pending = wait(...args);
      installed = session.frameWaiters.length === 1;
      controller.abort(reason);
      return pending;
    });
    const result = await manager
      .execute(started.value.session_id, "wait", controller.signal)
      .finally(() => spy.mockRestore());
    expect(installed).toBe(true);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
    expect(result.error.capturedOutput?.stdout).toBe("");
    expect(result.error.partialObservation).toMatchObject({
      parameters: { session_id: started.value.session_id, command: "wait" },
      normalized_result: { output: "", completion_status: "unknown" },
      raw_result: null,
    });
    expect(manager.status(started.value.session_id)?.state).toBe("closed");
  },
);

it.skipIf(process.platform === "win32").each([false, true])(
  "maps a frame-wait listener installation failure without losing cleanup (incomplete=%s)",
  async (incomplete) => {
    const injected = createInjectedProcess();
    const { manager, started } = await startInjected(
      injected.spawnProcess,
      {
        stopProcess: async () =>
          incomplete
            ? {
                status: "incomplete",
                code: "stop-failed",
                reason: "injected stop uncertainty",
              }
            : { status: "stopped", inferior: { state: "none_observed" } },
      },
      { REA_DEBUGGER_COMMAND_DEADLINE_MS: "1000" },
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const controller = new AbortController();
    let registrations = 0;
    const signal = {
      get aborted() {
        return false;
      },
      addEventListener(
        type: Parameters<AbortSignal["addEventListener"]>[0],
        listener: Parameters<AbortSignal["addEventListener"]>[1],
        options?: Parameters<AbortSignal["addEventListener"]>[2],
      ) {
        registrations += 1;
        if (registrations === 2)
          throw new Error("injected frame waiter registration failure");
        controller.signal.addEventListener(type, listener, options);
      },
      removeEventListener: controller.signal.removeEventListener.bind(
        controller.signal,
      ),
      dispatchEvent: controller.signal.dispatchEvent.bind(controller.signal),
      onabort: null,
      reason: undefined,
      throwIfAborted: () => undefined,
    } as AbortSignal;
    const result = await manager.execute(
      started.value.session_id,
      "wait",
      signal,
    );
    expect(result.ok).toBe(false);
    if (!result.ok && incomplete)
      expect(result.error.cleanup?.reason).toContain(
        "injected stop uncertainty",
      );
  },
);

it.skipIf(process.platform === "win32")(
  "correlates an injected command frame with its generated marker",
  async () => {
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        const marker = /!echo (.+)\n/u.exec(text)?.[1];
        if (marker !== undefined)
          setImmediate(() => control.output(Buffer.from(`output${marker}\0`)));
      },
    });
    const { manager, started } = await startInjected(injected.spawnProcess);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const result = await manager.execute(started.value.session_id, "dr");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.result.output).toBe("output");
  },
);

it.skipIf(process.platform === "win32")(
  "preserves process-exit evidence when exit occurs before frame waiting",
  async () => {
    const injected = createInjectedProcess({
      onWrite: (_text, control) => control.exit(),
    });
    const { manager, started } = await startInjected(injected.spawnProcess);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const result = await manager.execute(started.value.session_id, "dr");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.result.completion_status).toBe("unknown");
      expect(result.value.result).toMatchObject({
        command: "dr",
        output: "",
        output_truncated: false,
        completion_status: "unknown",
        backend: null,
      });
      expect(result.value.evidence.raw_result).toBeNull();
      expect(result.value.evidence.limitations).toEqual([
        expect.stringMatching(
          /session target is the launch file.*do not rebind/iu,
        ),
        expect.stringMatching(/launch file could not be hashed.*unknown/iu),
        expect.stringMatching(
          /Rizin exited.*output is partial.*completion is unknown/iu,
        ),
        expect.stringMatching(/unrestricted.*shell.*network.*mutate/iu),
        expect.stringMatching(
          /incomplete completion.marker prefix.*diagnostics/iu,
        ),
        expect.stringMatching(
          /launch provenance.*does not establish.*current target/iu,
        ),
      ]);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "rejects a queued command when the process exits before its frame wait begins",
  async () => {
    const writes: string[] = [];
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        writes.push(text);
        const marker = /!echo (.+)\n/u.exec(text)?.[1];
        if (marker !== undefined) setImmediate(() => control.exit());
      },
    });
    const { manager, started } = await startInjected(injected.spawnProcess);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const first = manager.execute(started.value.session_id, "first");
    const queued = manager.execute(started.value.session_id, "second");
    expect((await first).ok).toBe(true);
    const second = await queued;
    expect(second.ok).toBe(false);
    if (!second.ok)
      expect(second.error).toMatchObject({
        _tag: "AnalysisCapabilityUnavailableError",
        reason: expect.stringContaining(
          "The Rizin process exited (exit code null, signal SIGTERM)",
        ),
      });
    expect(writes.some((text) => text.includes("second\n"))).toBe(false);
  },
);

it
  .skipIf(process.platform === "win32")
  .each([null, { selected: "opaque reason" }])(
  "preserves exact caller cancellation through incomplete cleanup: %j",
  async (reason) => {
    const controller = new AbortController();
    const injected = createInjectedProcess({
      onWrite: (_text, control) => {
        control.output("partial\0");
        controller.abort(reason);
      },
    });
    let retained = true;
    const { manager, started } = await startInjected(injected.spawnProcess, {
      stopProcess: async () =>
        retained
          ? {
              status: "incomplete",
              code: "stop-failed",
              reason: "owned stop pending",
            }
          : { status: "stopped", inferior: { state: "none_observed" } },
    });
    if (!started.ok) throw started.error;
    const result = await manager.execute(
      started.value.session_id,
      "wait",
      controller.signal,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
    expect(result.error.capturedOutput?.stdout).toContain("partial");
    expect(result.error.partialObservation).toBeDefined();
    expect(result.error.cleanupIncomplete).toBe(true);
    retained = false;
    expect((await manager.close(started.value.session_id)).ok).toBe(true);
    expect(result.error.cleanupIncomplete).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "carries output-limit cleanup through a fresh marker and inferior readback",
  async () => {
    const writes: string[] = [];
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        writes.push(text);
        const marker = /!echo (.+)\n/u.exec(text)?.[1];
        if (marker === undefined) return;
        if (text.startsWith("noisy\n"))
          control.output(`too much output\0${marker}\0`);
        else if (text.startsWith("!echo __REA_CLEANUP_SYNC_"))
          control.output(`stale frame\0${marker}\0`);
        else if (text.startsWith("olj\n")) control.output(`[]\0${marker}\0`);
        else throw new Error(`Unexpected cleanup command: ${text}`);
      },
    });
    const { manager, started } = await startInjected(
      injected.spawnProcess,
      {
        // The injected stream has no OS process identity. Exercise protocol detach
        // here; real debugger process ownership is covered by process boundaries.
        stopProcess: async (session) => {
          if (session.exited)
            return {
              status: "already_exited",
              inferior: { state: "none_observed" },
            };
          try {
            await session.detachInferior?.();
            injected.control.exit();
            return { status: "stopped", inferior: { state: "none_observed" } };
          } catch (cause) {
            return {
              status: "incomplete",
              code: "stop-failed",
              reason: String(cause),
            };
          }
        },
      },
      { REA_DEBUGGER_MAX_COMMAND_OUTPUT_BYTES: "8" },
    );
    if (!started.ok) throw started.error;
    const result = await manager.execute(started.value.session_id, "noisy");
    if (!result.ok) throw result.error;
    expect(writes.some((text) => text.startsWith("olj\n"))).toBe(true);
    const closed = await manager.close(started.value.session_id);
    if (!closed.ok) throw closed.error;
    expect(manager.status(started.value.session_id)).toBeUndefined();
  },
);

it.skipIf(process.platform === "win32")(
  "terminates output-limit cleanup when the transport cannot resynchronize",
  async () => {
    const writes: string[] = [];
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        writes.push(text);
        const marker = /!echo (.+)\n/u.exec(text)?.[1];
        if (marker === undefined) return;
        if (text.startsWith("noisy\n"))
          control.output(`too much output\0${marker}\0`);
        else if (text.startsWith("olj\n")) control.output(`[]\0${marker}\0`);
      },
    });
    const { manager, started } = await startInjected(
      injected.spawnProcess,
      { stopProcess: stopOwnedDebuggerProcess },
      { REA_DEBUGGER_MAX_COMMAND_OUTPUT_BYTES: "8" },
    );
    if (!started.ok) throw started.error;
    const result = await manager.execute(started.value.session_id, "noisy");
    if (!result.ok) throw result.error;
    expect(result.value.result.output_truncated).toBe(true);
    expect(result.value.evidence.limitations).toContainEqual(
      expect.stringMatching(/terminated without a verified inferior detach/iu),
    );
    expect(writes.some((text) => text.startsWith("olj\n"))).toBe(false);
    expect(manager.status(started.value.session_id)?.state).toBe("closed");
    const closed = await manager.close(started.value.session_id);
    if (!closed.ok) throw closed.error;
    expect(manager.status(started.value.session_id)).toBeUndefined();
  },
);

it.skipIf(process.platform === "win32")(
  "retains the producing protocol diagnosis after cleanup synchronization recovers transport",
  async () => {
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        const marker = /!echo (.+)\n/u.exec(text)?.[1];
        if (marker === undefined) return;
        if (text.startsWith("!echo __REA_CLEANUP_SYNC_"))
          control.output(`${marker}\0`);
        else if (text.startsWith("olj\n")) control.output(`[]\0${marker}\0`);
        else throw new Error(`Unexpected command: ${text}`);
      },
    });
    const { manager, started } = await startInjected(injected.spawnProcess, {
      stopProcess: stopOwnedDebuggerProcess,
    });
    if (!started.ok) throw started.error;
    injected.control.output("unsolicited\0");
    const result = await manager.execute(
      started.value.session_id,
      "never dispatched",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({
        _tag: "AnalysisCapabilityUnavailableError",
        reason: expect.stringMatching(
          /unsolicited Rizin frames.*before a command.*no longer.*safely correlated/i,
        ),
      });
      expect(result.error.cleanupIncomplete).toBe(false);
    }
    expect(manager.status(started.value.session_id)?.state).toBe("closed");
  },
);

it.skipIf(process.platform === "win32").each([
  { stage: "output", incomplete: false },
  { stage: "output", incomplete: true },
  { stage: "timeout", incomplete: false },
  { stage: "timeout", incomplete: true },
  { stage: "exited", incomplete: false },
  { stage: "exited", incomplete: true },
] as const)(
  "preserves cancellation during $stage final cleanup (incomplete=$incomplete)",
  async ({ stage, incomplete }) => {
    const controller = new AbortController();
    const reason = { boundary: "final cleanup" };
    const debuggerFinalCleanup = phaseGate();
    let stopping = true;
    const injected = createInjectedProcess({
      onWrite: (_text, control) => {
        if (stage === "output")
          control.output("beyond selected output budget\0");
        if (stage === "exited") {
          control.output("partial\0");
          control.exit();
        }
      },
    });
    const { manager, started } = await startInjected(
      injected.spawnProcess,
      {
        stopProcess: async () => {
          if (stopping) {
            await debuggerFinalCleanup.hold();
          }
          return incomplete && stopping
            ? {
                status: "incomplete",
                code: "stop-failed",
                reason: "stop settlement pending",
              }
            : { status: "stopped", inferior: { state: "none_observed" } };
        },
      },
      {
        REA_DEBUGGER_COMMAND_DEADLINE_MS: "10",
        REA_DEBUGGER_MAX_COMMAND_OUTPUT_BYTES: stage === "output" ? "8" : "128",
      },
    );
    if (!started.ok) throw started.error;
    const pending = manager.execute(
      started.value.session_id,
      "noisy",
      controller.signal,
    );
    await withVerifierCleanup(async () => {
      await debuggerFinalCleanup.reached(pending, "debugger final cleanup");
      controller.abort(reason);
      debuggerFinalCleanup.release();
      const result = await pending;
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatchObject({
        _tag: "AnalysisCancelledError",
        cleanupIncomplete: incomplete,
      });
      expect(result.error.cause).toBe(reason);
      expect(result.error.capturedOutput?.stdout).toBe(
        stage === "output" ? "beyond s" : stage === "exited" ? "partial" : "",
      );
      expect(result.error.partialObservation).toBeDefined();
      if (incomplete) {
        stopping = false;
        expect((await manager.close(started.value.session_id)).ok).toBe(true);
        expect(result.error.cleanupIncomplete).toBe(false);
      }
    }, [
      debuggerFinalCleanup.release,
      async () => {
        await pending;
      },
      () => {
        stopping = false;
      },
    ]);
  },
);

it.skipIf(process.platform === "win32")(
  "accepts cleanup readback larger than the caller command-output cap",
  async () => {
    const cleanupReadback = `${" ".repeat(32)}[]`;
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        const marker = /!echo (.+)\n/u.exec(text)?.[1];
        if (marker === undefined) return;
        if (text.startsWith("ok\n")) control.output(`ok\0${marker}\0`);
        else if (text.startsWith("olj\n"))
          control.output(`${cleanupReadback}\0${marker}\0`);
        else control.output(`${marker}\0`);
      },
    });
    const { manager, started } = await startInjected(
      injected.spawnProcess,
      {
        stopProcess: async (session) => {
          try {
            await session.detachInferior?.();
            injected.control.exit();
            return { status: "stopped", inferior: { state: "none_observed" } };
          } catch (cause) {
            return {
              status: "incomplete",
              code: "stop-failed",
              reason: String(cause),
            };
          }
        },
      },
      { REA_DEBUGGER_MAX_COMMAND_OUTPUT_BYTES: "8" },
    );
    if (!started.ok) throw started.error;
    const executed = await manager.execute(started.value.session_id, "ok");
    if (!executed.ok) throw executed.error;
    expect(executed.value.result.completion_status).toBe("complete");
    expect(Buffer.byteLength(cleanupReadback, "utf8")).toBeGreaterThan(8);
    const closed = await manager.close(started.value.session_id);
    if (!closed.ok) throw closed.error;
    expect(closed.value).toEqual({ target_state: "none_observed" });
  },
);

it.skipIf(process.platform === "win32")(
  "retains a startup protocol diagnosis across successful cleanup synchronization",
  async () => {
    const injected = createInjectedProcess({
      startup: (control) => control.stdinError(),
      onWrite: (text, control) => {
        const marker = /!echo (.+)\n/u.exec(text)?.[1];
        if (marker === undefined) return;
        control.output(
          text.startsWith("olj\n") ? `[]\0${marker}\0` : `${marker}\0`,
        );
      },
    });
    const { started } = await startInjected(injected.spawnProcess, {
      stopProcess: stopOwnedDebuggerProcess,
    });
    expect(started.ok).toBe(false);
    if (!started.ok)
      expect(started.error).toMatchObject({
        _tag: "AnalysisCapabilityUnavailableError",
        reason: "Rizin stdin stream failed: injected stdin error",
        cleanupIncomplete: false,
      });
  },
);

it.skipIf(process.platform === "win32").each([false, true])(
  "preserves cancellation observed during failed startup cleanup (incomplete=%s)",
  async (incomplete) => {
    const controller = new AbortController();
    const reason = { boundary: "startup cleanup" };
    const injected = createInjectedProcess({
      startup: (control) => control.stdinError(),
    });
    let retained = true;
    const manager = createManager(
      { REA_RIZIN_COMMAND: "injected-rizin" },
      {
        spawnProcess: injected.spawnProcess,
        stopProcess: async () => {
          controller.abort(reason);
          return incomplete && retained
            ? {
                status: "incomplete",
                code: "stop-failed",
                reason: "stop settlement pending",
              }
            : { status: "stopped", inferior: { state: "none_observed" } };
        },
      },
    );
    const result = await manager.start(
      { path: "/tmp/injected", inferior_tty: await rizinTestInferiorTty() },
      controller.signal,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const primary = result.error.cleanupPrimary ?? result.error;
    expect(primary).toMatchObject({
      _tag: "AnalysisCapabilityUnavailableError",
      reason: "Rizin stdin stream failed: injected stdin error",
    });
    expect(primary.secondaryFailures[0]).toMatchObject({
      _tag: "AnalysisCancelledError",
    });
    expect(primary.secondaryFailures[0]?.cause).toBe(reason);
    expect(result.error.cleanupIncomplete).toBe(incomplete);
    if (incomplete) {
      // The composed failure names why cleanup is incomplete at its top level.
      expect(result.error.diagnostics).toMatchObject({
        debugger_cleanup: "stop-failed",
      });
      retained = false;
      await manager.closeAll();
      expect(result.error.cleanupIncomplete).toBe(false);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "binds command Evidence to the session and the launch file hashed before Rizin starts",
  async () => {
    const directory = await createTestTempDirectory("rea-rizin-launch-");
    const launchFile = join(directory, "target.bin");
    await writeFile(launchFile, "launch bytes");
    const missing = join(directory, "missing.bin");
    for (const path of [launchFile, missing]) {
      const injected = createInjectedProcess({
        // Rewriting the file after the hash must not rebind the session.
        beforeSpawnReturns: () => {
          if (path === launchFile) writeFileSync(launchFile, "after spawn");
        },
        onWrite: (text, control) => {
          const marker = /!echo (.+)\n/u.exec(text)?.[1];
          if (marker !== undefined)
            setImmediate(() => {
              control.output(Buffer.from([0]));
              control.output(Buffer.from(`${marker}\0`));
            });
        },
      });
      const manager = createManager(
        { REA_RIZIN_COMMAND: "injected-rizin" },
        { spawnProcess: injected.spawnProcess },
      );
      const started = await manager.start({
        path,
        inferior_tty: await rizinTestInferiorTty(),
      });
      if (!started.ok) throw started.error;
      const first = await manager.execute(started.value.session_id, "dr");
      if (!first.ok) throw first.error;
      await writeFile(launchFile, "between commands");
      const result = await manager.execute(started.value.session_id, "dr");
      if (!result.ok) throw result.error;
      expect(
        result.value.evidence.subject,
        "later commands keep the subject bound at start",
      ).toEqual(first.value.evidence.subject);
      expect(
        result.value.evidence.subject,
        "the subject is the minted session bound to its launch file, or an explicit unknown when the file could not be hashed",
      ).toEqual({
        identity: {
          kind: "session",
          session_kind: "rizin",
          id: started.value.session_id,
          target:
            path === launchFile
              ? {
                  kind: "file",
                  sha256: createHash("sha256")
                    .update("launch bytes")
                    .digest("hex"),
                  format: "file",
                  architecture: null,
                  selection: null,
                }
              : { kind: "unknown", reason: "not-observed" },
        },
        name: null,
        local_path: null,
      });
      expect(
        result.value.evidence.limitations.some((limitation) =>
          /launch file could not be hashed/iu.test(limitation),
        ),
        "only an unhashable launch file records the hash failure",
      ).toBe(path === missing);
    }
  },
);
