import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "./analysisErrorCore.js";
import type { AnalysisError } from "./analysisErrorBase.js";
import type { AnalysisRefusal } from "./analysisRefusal.js";
import { ArtifactOperationError } from "./artifactOperationError.js";
import { BrowserObservationError } from "./browserObservationError.js";

export const analysisErrorRefusal = (
  error: AnalysisError,
): AnalysisRefusal | undefined => {
  if (
    (error instanceof AnalysisResourceConstraintError ||
      error instanceof ArtifactOperationError) &&
    error.fixedAllowance !== undefined
  )
    return {
      kind: "fixed_ceiling",
      operation: error.operation,
      ceiling: error.fixedAllowance,
    };
  if (error instanceof AnalysisResourceConstraintError) {
    if (error.hostCapacity !== undefined)
      return {
        kind: "host_capacity",
        operation: error.operation,
        capacity: error.hostCapacity,
      };
    const { limit } = error;
    if (
      limit !== undefined &&
      (!("control_kind" in limit) || limit.control_kind === "parameter") &&
      !(
        "measuredExhaustion" in error.recovery &&
        error.recovery.measuredExhaustion === true
      )
    )
      return {
        kind: "adjustable_budget",
        operation: error.operation,
        budget: limit,
      };
    return undefined;
  }
  if (
    ((error instanceof ArtifactOperationError &&
      (error.reason === "limit" || error.readerLimit !== undefined)) ||
      error instanceof BrowserObservationError) &&
    error.limit !== undefined &&
    (!("control_kind" in error.limit) ||
      error.limit.control_kind === "parameter")
  )
    return {
      kind: "adjustable_budget",
      operation: error.operation,
      budget: error.limit,
    };
  if (
    error instanceof AnalysisInputError &&
    error.ambiguousSelector !== undefined
  )
    return {
      kind: "ambiguous_selector",
      operation: error.operation,
      selector: error.ambiguousSelector,
    };
  return undefined;
};
