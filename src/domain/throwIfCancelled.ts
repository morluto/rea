import { cancelledBy, isAborted } from "./analysisErrorCore.js";

/** Throw the operation's typed cancellation error when the signal has aborted. */
export const throwIfCancelled = (
  operation: string,
  signal: AbortSignal | undefined,
): void => {
  if (isAborted(signal)) throw cancelledBy(operation, signal);
};
