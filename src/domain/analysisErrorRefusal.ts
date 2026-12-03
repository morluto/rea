import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "./analysisErrorCore.js";
import type { AnalysisError } from "./analysisErrorBase.js";
import type { AnalysisRefusal } from "./analysisRefusal.js";
import { ArtifactOperationError } from "./artifactOperationError.js";
import { BrowserObservationError } from "./browserObservationError.js";

/**
 * The typed refusal an error carries, attributed to the error's operation so
 * a re-attributed error names the request that was refused. A registered
 * setting and a per-call parameter are adjustable budgets; an environment
 * control is not. Occupied capacity keeps its wait-and-retry recovery even
 * when a setting bounds it.
 */
export const analysisErrorRefusal = (
  error: AnalysisError,
): AnalysisRefusal | undefined => {
  if (error instanceof AnalysisResourceConstraintError) {
    if (error.fixedAllowance !== undefined)
      return {
        kind: "fixed_ceiling",
        operation: error.operation,
        ceiling: error.fixedAllowance,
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
    error instanceof ArtifactOperationError &&
    error.fixedAllowance !== undefined
  )
    return {
      kind: "fixed_ceiling",
      operation: error.operation,
      ceiling: error.fixedAllowance,
    };
  // A reader admission backed by a registered setting (artifact.member_count)
  // is the same adjustable budget, with the per-call field as `parameter`.
  if (
    error instanceof ArtifactOperationError &&
    error.readerLimit !== undefined &&
    error.limit !== undefined &&
    !("control_kind" in error.limit)
  )
    return {
      kind: "adjustable_budget",
      operation: error.operation,
      budget: error.limit,
    };
  // Armed timeline retention is a browser observation failure, not a
  // resource-constraint error. A bound setting is still an adjustable budget.
  if (
    error instanceof BrowserObservationError &&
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
