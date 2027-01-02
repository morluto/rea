import { setImmediate as nextTurn } from "node:timers/promises";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { assert, expect, it } from "vitest";

import { ok } from "../../../../src/domain/result.js";
import {
  NativeCommandFailure,
  XcrunCommandRunner,
  type NativeCommandLauncher,
} from "../../../../src/providers/NativeCommandRunner.js";
import { phaseGate } from "../../../support/lifecycleHarness.js";

it.skipIf(process.platform === "win32")(
  "honors cancellation while retrying a retained native command cleanup",
  async () => {
    const gate = phaseGate();
    let cleanups = 0;
    const launcher: NativeCommandLauncher = async (options) => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: () => true,
      });
      setImmediate(() => {
        child.stdout.end("native output");
        child.stderr.end();
        child.exitCode = 0;
        child.emit("exit", 0, null);
        setImmediate(() => child.emit("close", 0, null));
      });
      return {
        process: child,
        ownership: {
          runId: options.runId,
          leaderPid: 44_000,
          processGroupId: 44_000,
          expectedParentPid: process.pid,
        },
        cleanup: async () => {
          cleanups += 1;
          if (cleanups === 1)
            return {
              cleaned: false,
              reason: "native command cleanup remains unverified",
            };
          await gate.hold();
          return { cleaned: true, signaled: false };
        },
      };
    };
    const runner = new XcrunCommandRunner(
      {},
      async () =>
        ok({
          invocationPath: process.execPath,
          resolvedPath: process.execPath,
          sha256: "a".repeat(64),
        }),
      launcher,
    );
    const first = await runner.run("file", [], {});
    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.error.cleanupOwner).toBeDefined();
    expect(cleanups).toBe(1);

    const waiting = new AbortController();
    const pending = runner.run("file", ["must-not-launch"], {
      signal: waiting.signal,
    });
    try {
      await gate.reached(pending, "retained cleanup retry");
      const reason = new Error("Cancelled during native command cleanup retry");
      waiting.abort(reason);
      const outcome = await Promise.race([
        pending,
        nextTurn("waiting for retained cleanup" as const),
      ]);
      if (typeof outcome === "string") throw new Error(outcome);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      assert.instanceOf(outcome.error, NativeCommandFailure);
      expect(outcome.error.reason).toBe("cancelled");
      expect(outcome.error.cancellation?.reason).toBe(reason);
      expect(cleanups).toBe(2);
      gate.release();
      expect(await runner.retryCleanup?.()).toEqual([]);
      expect(cleanups).toBe(2);
    } finally {
      waiting.abort();
      gate.release();
      await pending;
    }
  },
);
