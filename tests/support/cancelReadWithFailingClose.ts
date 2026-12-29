import { stat } from "node:fs/promises";
import { expect } from "vitest";
import type { AnalysisError } from "../../src/domain/analysisErrorBase.js";
import { AnalysisCancelledError } from "../../src/domain/analysisErrorCore.js";
import type { Result } from "../../src/domain/result.js";
import { interceptFileHandles } from "./interceptFileHandles.js";

export const cancelReadWithFailingClose = async (
  path: string,
  controller: AbortController,
  reason: unknown,
  holdClose?: () => Promise<void>,
) => {
  const identity = await stat(path);
  let intercepted = false;
  let failing = true;
  const state = { closeAttempts: 0 };
  interceptFileHandles("read", async ({ handle, args, run }) => {
    if (!intercepted) {
      const current = await handle.stat();
      if (current.dev === identity.dev && current.ino === identity.ino) {
        intercepted = true;
        const close = handle.close.bind(handle);
        handle.close = async () => {
          state.closeAttempts += 1;
          if (state.closeAttempts === 1) await holdClose?.();
          if (failing) throw new Error("controlled descriptor close failure");
          await close();
        };
        controller.abort(reason);
      }
    }
    return run(...args);
  });
  return {
    state,
    release: () => {
      failing = false;
    },
  };
};

export const expectCancelledReadCleanup = async (
  path: string,
  execute: (signal: AbortSignal) => Promise<Result<unknown, AnalysisError>>,
  close: () => Promise<Result<unknown, AnalysisError>>,
) => {
  const controller = new AbortController();
  const reason = new Error("caller cancelled");
  const fault = await cancelReadWithFailingClose(path, controller, reason);
  let result: Result<unknown, AnalysisError>;
  try {
    result = await execute(controller.signal);
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error.cleanupPrimary).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cleanupPrimary?.cause).toBe(reason);
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toContain(path);
  } finally {
    fault.release();
    expect(await close()).toMatchObject({ ok: true });
  }
  expect(fault.state.closeAttempts).toBe(2);
  expect(result.error.cleanupIncomplete).toBe(false);
};
