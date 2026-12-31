import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import { withInheritedCleanupOwnership } from "../domain/analysisErrorCleanup.js";
import type { AnalysisOperation } from "../ports/AnalysisProvider.js";

export const rizinRollbackFailure = (
  operation: AnalysisOperation,
  failure: AnalysisError,
  reason: string,
): AnalysisError => {
  const reported = new AnalysisOutputError(operation, reason, {
    cause: failure,
    ...(failure.capturedOutput === undefined
      ? {}
      : { capturedOutput: failure.capturedOutput }),
    ...(failure.partialObservation === undefined
      ? {}
      : { partialObservation: failure.partialObservation }),
    ...(failure.cleanupIncomplete
      ? {
          cleanup: {
            reason: failure.cleanup?.reason ?? failure.message,
            resources: failure.cleanupResources,
          },
        }
      : {}),
  });
  for (const secondary of failure.secondaryFailures)
    reported.retainSecondaryFailure(secondary);
  return withInheritedCleanupOwnership(reported, failure);
};
