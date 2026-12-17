import { addAbortListener } from "node:events";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { isAborted } from "../domain/analysisErrorCore.js";

const OPERATION = "capture_electron_scenario" as const;

export const runWithExecutionLimits = async <Value>(
  operation: Promise<Value>,
  signal: AbortSignal | undefined,
  deadline?: number,
): Promise<Value> => {
  if (isAborted(signal)) {
    void operation.catch(() => undefined);
    throw new BrowserObservationError(OPERATION, "cancelled", {
      cause: signal.reason,
    });
  }
  if (signal === undefined && deadline === undefined) return operation;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let subscription: Disposable | undefined;
  const interruptions: Promise<never>[] = [];
  if (deadline !== undefined)
    interruptions.push(
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new BrowserObservationError(OPERATION, "timeout")),
          Math.max(1, deadline - performance.now()),
        );
      }),
    );
  if (signal !== undefined)
    interruptions.push(
      new Promise<never>((_, reject) => {
        subscription = addAbortListener(signal, () =>
          reject(
            new BrowserObservationError(OPERATION, "cancelled", {
              cause: signal.reason,
            }),
          ),
        );
      }),
    );
  try {
    const value =
      interruptions.length === 0
        ? await operation
        : await Promise.race([operation, ...interruptions]);
    if (deadline !== undefined && performance.now() >= deadline)
      throw new BrowserObservationError(OPERATION, "timeout");
    return value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    subscription?.[Symbol.dispose]();
  }
};
