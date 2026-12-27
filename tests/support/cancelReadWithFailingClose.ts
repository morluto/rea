import { open, type FileHandle } from "node:fs/promises";
import { expect, onTestFinished, vi } from "vitest";
import type { AnalysisError } from "../../src/domain/analysisErrorBase.js";
import { AnalysisCancelledError } from "../../src/domain/analysisErrorCore.js";
import type { Result } from "../../src/domain/result.js";

type FileHandleRead = (
  this: FileHandle,
  ...args: unknown[]
) => Promise<{ readonly bytesRead: number; readonly buffer: unknown }>;

export const cancelReadWithFailingClose = async (
  path: string,
  controller: AbortController,
  reason: unknown,
  holdClose?: () => Promise<void>,
) => {
  const probe = await open(path, "r");
  const identity = await probe.stat();
  const prototype = Object.getPrototypeOf(probe) as { read: FileHandleRead };
  await probe.close();
  const originalRead = prototype.read;
  let intercepted = false;
  let failing = true;
  const state = { closeAttempts: 0 };
  const reads = vi.spyOn(prototype, "read").mockImplementation(async function (
    this: FileHandle,
    ...args: unknown[]
  ) {
    if (!intercepted) {
      const current = await this.stat();
      if (current.dev === identity.dev && current.ino === identity.ino) {
        intercepted = true;
        const close = this.close.bind(this);
        this.close = async () => {
          state.closeAttempts += 1;
          if (state.closeAttempts === 1) await holdClose?.();
          if (failing) throw new Error("controlled descriptor close failure");
          await close();
        };
        controller.abort(reason);
      }
    }
    return originalRead.call(this, ...args);
  });
  onTestFinished(() => reads.mockRestore());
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
