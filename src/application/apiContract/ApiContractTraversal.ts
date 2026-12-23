import { setImmediate } from "node:timers/promises";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { cancelledBy, carriedReason } from "../../domain/analysisErrorCore.js";
import { err, type Result } from "../../domain/result.js";
import { API_CONTRACT_OPERATION as operation } from "../../domain/apiContract/apiContract.js";

const cancelSteps = <Value>(
  steps: Generator<void, Result<Value, AnalysisError>>,
  reason: unknown,
): Result<Value, AnalysisError> => {
  const cancellation = cancelledBy(operation, carriedReason(reason));
  try {
    const stopped = steps.throw(cancellation);
    if (stopped.done && !stopped.value.ok) return stopped.value;
  } catch (cause) {
    if (cause !== cancellation) throw cause;
  }
  return err(cancellation);
};

export const completeApiContractSteps = async <Value>(
  steps: Generator<void, Result<Value, AnalysisError>>,
  signal?: AbortSignal,
): Promise<Result<Value, AnalysisError>> => {
  let completed = false;
  try {
    for (;;) {
      if (signal?.aborted) return cancelSteps(steps, signal.reason);
      const next = steps.next();
      if (next.done) {
        completed = true;
        if (!next.value.ok) return next.value;
        await setImmediate();
        return next.value;
      }
      await setImmediate();
    }
  } finally {
    if (!completed) steps.return(undefined as never);
  }
};
