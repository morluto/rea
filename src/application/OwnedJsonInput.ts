import { setImmediate } from "node:timers/promises";

import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { freezeOwnedJsonSnapshotSteps } from "../domain/immutableJson.js";
import {
  jsonValueValidationSteps,
  type JsonValue,
} from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";

const finish = async <Value>(
  steps: Generator<void, Value>,
  signal?: AbortSignal,
): Promise<Value> => {
  let completed = false;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const step = steps.next();
      if (step.done) {
        completed = true;
        return step.value;
      }
      await setImmediate(undefined, signal === undefined ? {} : { signal });
    }
  } finally {
    if (!completed) steps.return(undefined as never);
  }
};

export const sealOwnedJsonInput = async (
  value: unknown,
  operation: string,
  signal?: AbortSignal,
): Promise<Result<JsonValue, AnalysisInputError>> => {
  const issue = await finish(jsonValueValidationSteps(value), signal);
  if (issue !== undefined)
    return err(
      new AnalysisInputError(operation, { userMessage: issue }, [
        {
          path: [],
          reason: "invalid_value",
          expected: "bounded JSON-safe input",
          message: issue,
        },
      ]),
    );
  return ok(
    await finish(freezeOwnedJsonSnapshotSteps(value as JsonValue), signal),
  );
};
