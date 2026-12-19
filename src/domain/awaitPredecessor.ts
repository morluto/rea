import { cancelledBy } from "./analysisErrorCore.js";

export const awaitPredecessor = (
  predecessor: Promise<void>,
  operation: string,
  signal?: AbortSignal,
): Promise<void> =>
  new Promise((resolve, reject) => {
    const abort = () => {
      if (!signal?.aborted) return;
      signal.removeEventListener("abort", abort);
      reject(cancelledBy(operation, signal));
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted === true) abort();
    void predecessor.then(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    });
  });
