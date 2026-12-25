import { addAbortListener } from "node:events";
import type { Result } from "../domain/result.js";
import {
  cancelledBy,
  type CarriedCancellationReason,
} from "../domain/analysisErrorCore.js";

export class AbortedWait implements CarriedCancellationReason {
  constructor(readonly carried: unknown) {}
}

export const waitForAbortable = async <Value>(
  pending: Promise<Value>,
  signal: AbortSignal | undefined,
): Promise<Value | AbortedWait> => {
  if (signal === undefined) return pending;
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const cancelled = new Promise<AbortedWait>((resolve) => {
    if (signal.aborted) {
      resolve(new AbortedWait(signal.reason));
      return;
    }
    listener = addAbortListener(signal, () =>
      resolve(new AbortedWait(signal.reason)),
    );
  });
  try {
    return await Promise.race([cancelled, pending]);
  } finally {
    listener?.[Symbol.dispose]();
  }
};

export const waitForRetainedResult = async <Value, Failure>(
  pending: Promise<Result<Value, Failure>>,
  signal: AbortSignal | undefined,
): Promise<Result<Value, Failure> | AbortedWait> => {
  const observed = await waitForAbortable(pending, signal);
  if (observed instanceof AbortedWait || !observed.ok) return observed;
  return signal?.aborted ? new AbortedWait(signal.reason) : observed;
};

export const waitForCommandTurn = async (
  previous: Promise<void>,
  signal: AbortSignal | undefined,
  operation: string,
): Promise<void> => {
  const outcome = await waitForAbortable(previous, signal);
  if (outcome instanceof AbortedWait) throw cancelledBy(operation, outcome);
};
