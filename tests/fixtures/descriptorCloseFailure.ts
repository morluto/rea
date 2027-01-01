import { setImmediate as nextTurn } from "node:timers/promises";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";
import { phaseGate, type PhaseGate } from "../support/lifecycleHarness.js";
import type { FileHandle, open } from "node:fs/promises";
import { expect, vi, type MockedFunction } from "vitest";
import type { ExecutionOptions } from "../../src/ports/AnalysisProvider.js";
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
  if (result.ok) throw new Error("Expected retained descriptor");
  expect(projectAnalysisError(result.error).code).toBe("cleanup_incomplete");
  expect(result.error).toMatchObject({
    cleanupIncomplete: true,
    cleanupResources: [cleanup.path, ...additionalResources],
    operation,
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
    return outcome.error;
  } finally {
    waiting.abort();
    gate.release();
    await inspection;
  }
};

export const expectWaitingDescriptorCancellation = async (
  cleanup: DescriptorCloseFailure,
  inspect: (signal: AbortSignal) => Promise<Result<unknown, AnalysisError>>,
) => {
  const [retained] = cleanup.handles;
  if (retained === undefined) throw new Error("Expected retained descriptor");
  const retry = phaseGate<FileHandle>();
  const close = retained.close.bind(retained);
  retained.close = async () => {
    await retry.hold(retained);
    await close();
  };
  try {
    return await expectCancellationDuringRetry(retry, inspect, (held) => {
      expect(held).toBe(retained);
      expect(cleanup.handles).toHaveLength(1);
      expect(retained.fd).toBeGreaterThanOrEqual(0);
    });
  } finally {
    retry.release();
    retained.close = close;
  }
};

export const expectDescriptorRetryCancellation = async <
  Input extends { path: string },
  Report,
>({
  openFile,
  provider,
  input,
  operation,
}: {
  openFile: MockedFunction<typeof open>;
  provider: {
    inspect(
      input: Input,
      options?: ExecutionOptions,
    ): Promise<Result<Report, AnalysisError>>;
    close(): Promise<void>;
  };
  input: Input;
  operation: string;
}): Promise<Report> => {
  const real =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  const handles: FileHandle[] = [];
  const cleanup = { path: input.path, denied: true, handles };
  openFile.mockImplementation(withDescriptorCloseFailure(real, cleanup).open);
  try {
    const first = await provider.inspect(input);
    expectRetainedDescriptor(first, cleanup, operation);
    if (first.ok) throw new Error("Expected retained descriptor");
    cleanup.denied = false;
    const cancellation = await expectWaitingDescriptorCancellation(
      cleanup,
      (signal) => provider.inspect(input, { signal }),
    );
    expect(cancellation).toMatchObject({ operation });
    const recovered = await provider.inspect(input);
    if (!recovered.ok) throw recovered.error;
    expect(handles.map((handle) => handle.fd)).toEqual([-1, -1]);
    expect(first.error.cleanupResources).toEqual([]);
    return recovered.value;
  } finally {
    cleanup.denied = false;
    try {
      await provider.close();
    } finally {
      openFile.mockReset();
    }
  }
};
