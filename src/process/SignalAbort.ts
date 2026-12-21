import type { AbortedSignal } from "../domain/analysisErrorCore.js";

export const isAbortWithReason = (cause: unknown, reason: unknown): boolean =>
  Object.is(cause, reason) ||
  (cause instanceof Error &&
    cause.name === "AbortError" &&
    "code" in cause &&
    cause.code === "ABORT_ERR" &&
    Object.is(cause.cause, reason));

export const isAbortOf = (
  cause: unknown,
  signal: AbortSignal | undefined,
): signal is AbortedSignal =>
  signal?.aborted === true && isAbortWithReason(cause, signal.reason);
