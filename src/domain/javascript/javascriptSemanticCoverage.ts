import { knownCoverage } from "../coverageAccumulator.js";
import { semanticResourceLimitFacts } from "./javascriptSemanticResourceLimits.js";
import type { JavaScriptSourceRange } from "./javascriptStaticAnalysisTypes.js";
import type { JavaScriptSemanticResourceLimit } from "./javascriptSemanticValueTypes.js";
import type { ApplicationCoverage } from "./javascriptApplicationEvidenceSchemas.js";
import {
  JAVASCRIPT_SEMANTIC_PRECISION_DEFAULTS,
  type JavaScriptSemanticPrecision,
} from "./javascriptSemanticPrecision.js";

export type JavaScriptSemanticReturnCoverage = {
  readonly retainedCount: number;
} & {
  readonly status: "complete" | "partial";
  readonly omittedCount: 0 | null;
};

export type JavaScriptSemanticCoverage = {
  readonly resourceLimits?: readonly JavaScriptSemanticResourceLimit[];
  readonly precision?: JavaScriptSemanticPrecision;
  readonly widenedReturnedReferences?: readonly JavaScriptSourceRange[];
} & (
  | { readonly status: "complete"; readonly omittedCount: 0 }
  | { readonly status: "partial"; readonly omittedCount: 0 | null }
  | { readonly status: "failed"; readonly omittedCount: null }
);

export const RETURNED_REFERENCE_WIDENING_LIMITATION =
  "Local returned-reference projections were conservatively widened; effects include additional source-local candidates.";

export const semanticCoverage = (
  parserPartial: boolean,
  resourceLimits: readonly JavaScriptSemanticResourceLimit[] = [],
  widenedReturnedReferences: readonly JavaScriptSourceRange[] = [],
  precision: JavaScriptSemanticPrecision = JAVASCRIPT_SEMANTIC_PRECISION_DEFAULTS,
): JavaScriptSemanticCoverage => {
  const details = {
    ...(widenedReturnedReferences.length > 0
      ? { widenedReturnedReferences }
      : {}),
    ...(precision === JAVASCRIPT_SEMANTIC_PRECISION_DEFAULTS
      ? {}
      : { precision }),
  };
  if (resourceLimits.length > 0)
    return {
      status: "partial",
      omittedCount: null,
      resourceLimits,
      ...details,
    };
  return {
    status:
      parserPartial || widenedReturnedReferences.length > 0
        ? "partial"
        : "complete",
    omittedCount: 0,
    ...details,
  };
};

export const semanticCoverageResourceLimits = (
  coverage: JavaScriptSemanticCoverage,
  // optional-fact-default: typed classifications only; the coverage state carries completeness.
): readonly JavaScriptSemanticResourceLimit[] => coverage.resourceLimits ?? [];

export const semanticResourceLimitCoverage = (
  resourceLimits: readonly JavaScriptSemanticResourceLimit[],
  precision: JavaScriptSemanticPrecision = JAVASCRIPT_SEMANTIC_PRECISION_DEFAULTS,
): ApplicationCoverage["limits"] =>
  resourceLimits.map((resourceLimit) => {
    const { value, unit } = semanticResourceLimitFacts(
      resourceLimit,
      precision,
    );
    return {
      name: `javascript_semantic_${resourceLimit.replaceAll("-", "_")}`,
      value,
      unit,
    };
  });

export const semanticReturnCoverage = (
  retainedCount: number,
  parserPartial: boolean,
): JavaScriptSemanticReturnCoverage => ({
  status: knownCoverage(!parserPartial, "parser recovery was partial"),
  retainedCount,
  omittedCount: 0,
});
