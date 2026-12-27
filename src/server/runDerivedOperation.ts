import { setImmediate } from "node:timers/promises";

import { AnalysisError } from "../domain/analysisErrorBase.js";
import { cancelledBy, isAborted } from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";
import { mcpProgressReporter, type McpProgressContext } from "./mcpProgress.js";
import type { EvidenceWorkflowExecution } from "../application/investigation/EvidenceWorkflowExecution.js";
import {
  withEvidenceSources,
  type AnalysisResultWithSources,
} from "../application/investigation/recordEvidenceSources.js";

export type DerivedComputation<Value> = () =>
  | Result<Value, AnalysisError>
  | Promise<Result<Value, AnalysisError>>;

export const runDerivedOperation = async <Value>(
  context: McpProgressContext,
  operation: string,
  compute: DerivedComputation<Value>,
  retainCompleted?: (value: Value) => EvidenceWorkflowExecution,
): Promise<AnalysisResultWithSources<Value>> => {
  const progress = mcpProgressReporter(context);
  await progress.report({
    phase: "prepare",
    completed: 0,
    total: 2,
    message: `Preparing ${operation}`,
  });
  await setImmediate();
  if (isAborted(context.mcpReq.signal))
    return err(cancelledBy(operation, context.mcpReq.signal));
  let value: Value;
  try {
    const result = await compute();
    if (!result.ok) return result;
    value = result.value;
  } catch (cause: unknown) {
    if (cause instanceof AnalysisError) return err(cause);
    throw cause;
  }
  const cancelledCompletion = (): AnalysisResultWithSources<Value> => {
    const completed = retainCompleted?.(value);
    const failure = err(cancelledBy(operation, context.mcpReq.signal));
    return completed === undefined
      ? failure
      : withEvidenceSources(
          { ...failure, completedEvidence: completed.evidence },
          completed.sources,
        );
  };
  await progress.report({
    phase: "compute",
    completed: 1,
    total: 2,
    message: `Computed ${operation}`,
  });
  await setImmediate();
  if (isAborted(context.mcpReq.signal)) return cancelledCompletion();
  await progress.report({
    phase: "complete",
    completed: 2,
    total: 2,
    message: `Completed ${operation}`,
    terminal: true,
  });
  await dispatchQueuedInterrupts();
  if (isAborted(context.mcpReq.signal)) return cancelledCompletion();
  return ok(value);
};
