import { setImmediate as nextTurn } from "node:timers/promises";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";
import type { PhaseGate } from "../support/lifecycleHarness.js";
import type { FileHandle } from "node:fs/promises";
import { expect } from "vitest";
import type { Result } from "../../src/domain/result.js";
import type { AnalysisError } from "../../src/domain/analysisErrorBase.js";

interface DescriptorCloseFailure {
  path: string;
  denied: boolean;
  handles: FileHandle[];
}

export const expectRetainedDescriptor = (
  result: Result<unknown, AnalysisError>,
  cleanup: DescriptorCloseFailure,
  operation: string,
  additionalResources: readonly string[] = [],
): void => {
  expect(result).toMatchObject({
    ok: false,
    error: {
      cleanupIncomplete: true,
      cleanupResources: [cleanup.path, ...additionalResources],
      operation,
    },
  });
  expect(cleanup.handles).toHaveLength(1);
  expect(cleanup.handles[0]?.fd).toBeGreaterThanOrEqual(0);
};

export const descriptorFailurePath = (
  resource: string,
  paths: Readonly<Record<"capture" | "tool" | "limiter", string>>,
): string => {
  switch (resource) {
    case "capture":
    case "tool":
    case "limiter":
      return paths[resource];
    case "kernel":
      return "/proc/self/limits";
    default:
      throw new Error(`Unknown descriptor failure resource: ${resource}`);
  }
};

export const withObservedOpens = (
  filesystem: typeof import("node:fs/promises"),
  observer: {
    opened: ((path: unknown, handle: FileHandle) => void) | undefined;
  },
) => ({
  ...filesystem,
  open: async (...args: Parameters<typeof filesystem.open>) => {
    const handle = await filesystem.open(...args);
    observer.opened?.(args[0], handle);
    return handle;
  },
});

export const withDescriptorCloseFailure = (
  filesystem: typeof import("node:fs/promises"),
  cleanup: DescriptorCloseFailure,
) =>
  withObservedOpens(filesystem, {
    opened: (path, handle) => {
      if (path !== cleanup.path) return;
      cleanup.handles.push(handle);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        if (cleanup.denied && handle.fd >= 0)
          throw new Error("Descriptor close deliberately denied");
        await close();
      };
    },
  });

export const expectCancellationDuringRetry = async <T>(
  gate: PhaseGate<T>,
  inspect: (signal: AbortSignal) => Promise<Result<unknown, AnalysisError>>,
  stillHeld: (retained: T) => void,
) => {
  const waiting = new AbortController();
  const inspection = inspect(waiting.signal);
  try {
    const retained = await gate.reached(inspection, "retained cleanup retry");
    const reason = new Error("Cancelled during cleanup retry");
    waiting.abort(reason);
    const outcome = await Promise.race([
      inspection,
      nextTurn("waiting for retained cleanup" as const),
    ]);
    if (typeof outcome === "string") throw new Error(outcome);
    if (outcome.ok) throw new Error("Expected cancellation during cleanup");
    expect(outcome.error._tag).toBe("AnalysisCancelledError");
    expect(projectAnalysisError(outcome.error)).toMatchObject({
      code: "cancelled",
    });
    expect(outcome.error.cause).toBe(reason);
    stillHeld(retained);
  } finally {
    waiting.abort();
    gate.release();
    await inspection;
  }
};
