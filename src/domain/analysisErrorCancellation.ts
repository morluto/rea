import {
  primaryAnalysisError,
  type AnalysisError,
} from "./analysisErrorBase.js";
import { AnalysisCancelledError } from "./analysisErrorCore.js";

export const analysisErrorWithCancellation = (
  failure: AnalysisError | undefined,
  cancellation: AnalysisCancelledError,
): AnalysisError => {
  if (failure === undefined) return cancellation;
  const primary = primaryAnalysisError(failure);
  if (
    !(primary instanceof AnalysisCancelledError) &&
    !primary.secondaryFailures.some(
      (secondary) =>
        secondary instanceof AnalysisCancelledError &&
        Object.is(secondary.cause, cancellation.cause),
    )
  )
    primary.retainSecondaryFailure(cancellation);
  return failure;
};
