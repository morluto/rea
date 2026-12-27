import {
  FUNCTION_COMPARISON_PROFILE,
  FUNCTION_COMPARISON_PROVIDER,
} from "./comparisonEvidenceIdentity.js";
import { createEvidence, type Evidence } from "./evidence.js";
import { unknownTarget } from "./targetIdentity.js";
import { canonicalJson } from "./comparisonSemantics.js";
import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";
import {
  functionSnapshotCoordinateContext,
  type FunctionSnapshot,
} from "./functionDossierEvidence.js";
import { functionMatch } from "./functionComparisonNormalization.js";
import {
  functionComparisonResultSchema,
  type FunctionComparisonResult,
} from "./functionComparisonSchemas.js";
import { overallStatus, summarize } from "./functionComparisonResults.js";
import { compareDimensions } from "./functionComparisonDimensions.js";
import { normalizedViewsSteps } from "./functionComparisonNormalizedViews.js";

export interface FunctionComparisonRequest {
  readonly includeNormalizedViews?: boolean;
  readonly maxNamedSymbolCodeUnits?: number;
  readonly maxNormalizedDiffEdits?: number;
  readonly normalizedDiffTimeoutMs?: number;
}

function* compareFunctionsSteps(
  left: FunctionSnapshot,
  right: FunctionSnapshot,
  request: FunctionComparisonRequest,
): Generator<void, FunctionComparisonResult> {
  const links = [left.evidence.evidence_id, right.evidence.evidence_id];
  const providersDiffer =
    canonicalJson(left.evidence.provider, "Function comparison") !==
    canonicalJson(right.evidence.provider, "Function comparison");
  const coordinateContext = functionSnapshotCoordinateContext(left, right);
  const match = functionMatch(left, right, coordinateContext);
  const dimensions = compareDimensions(left, right, {
    links,
    providersDiffer,
    sameIdentity:
      match.method === "same-entry" || match.method === "same-evidence",
    coordinateContext,
  });
  const changes = dimensions.filter(({ status }) => status !== "unchanged");
  return functionComparisonResultSchema.parse({
    status: overallStatus(dimensions, match.status),
    function_match: match,
    left_subject_sha256: left.target.sha256,
    right_subject_sha256: right.target.sha256,
    summary: summarize(dimensions),
    dimensions,
    changes,
    ...(request.includeNormalizedViews === true
      ? {
          normalized_views: yield* normalizedViewsSteps(left, right, {
            links,
            providersDiffer,
            sameEvidence: links[0] === links[1],
            ...(request.maxNamedSymbolCodeUnits === undefined
              ? {}
              : { namedSymbolCodeUnits: request.maxNamedSymbolCodeUnits }),
            ...(request.maxNormalizedDiffEdits === undefined
              ? {}
              : { diffEdits: request.maxNormalizedDiffEdits }),
            ...(request.normalizedDiffTimeoutMs === undefined
              ? {}
              : { diffTimeoutMs: request.normalizedDiffTimeoutMs }),
            callsStatus:
              dimensions.find(({ dimension }) => dimension === "calls")
                ?.status ?? "unknown",
          }),
        }
      : {}),
    limitations: [
      ...new Set([
        ...left.limitations.map((item) => `Left: ${item}`),
        ...right.limitations.map((item) => `Right: ${item}`),
        ...(providersDiffer
          ? [
              "Provider-specific pseudocode and assembly representations were not equated.",
            ]
          : []),
      ]),
    ].sort((a, b) => compareUnicodeCodePoints(a, b)),
  });
}

const finishComparison = <Value>(steps: Generator<void, Value>): Value => {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export const compareFunctions = (
  left: FunctionSnapshot,
  right: FunctionSnapshot,
  request: FunctionComparisonRequest = {},
): FunctionComparisonResult =>
  finishComparison(compareFunctionsSteps(left, right, request));

export function* compareFunctionSnapshotsWithEvidenceSteps(
  left: FunctionSnapshot,
  right: FunctionSnapshot,
  request: FunctionComparisonRequest = {},
): Generator<
  void,
  { comparison: FunctionComparisonResult; evidence: Evidence }
> {
  const comparison = yield* compareFunctionsSteps(left, right, request);
  const leftId = left.evidence.evidence_id;
  const rightId = right.evidence.evidence_id;
  const evidence = createEvidence(
    unknownTarget("derived-from-linked-evidence"),
    FUNCTION_COMPARISON_PROVIDER,
    {
      predicateType: "rea.function-comparison",
      operation: "compare_functions",
      analysisProfile: FUNCTION_COMPARISON_PROFILE,
      parameters: {
        left_evidence_id: leftId,
        right_evidence_id: rightId,
        ...(comparison.normalized_views === undefined
          ? {}
          : { include_normalized_views: true }),
        ...(request.maxNamedSymbolCodeUnits === undefined
          ? {}
          : { max_named_symbol_code_units: request.maxNamedSymbolCodeUnits }),
        ...(request.maxNormalizedDiffEdits === undefined
          ? {}
          : { max_normalized_diff_edits: request.maxNormalizedDiffEdits }),
        ...(request.normalizedDiffTimeoutMs === undefined
          ? {}
          : { normalized_diff_timeout_ms: request.normalizedDiffTimeoutMs }),
      },
      result: comparison,
      confidence: "derived",
      authority: "analyst-inference",
      limitations: [
        ...comparison.limitations,
        // optional-fact-default: views are absent only when the caller did not request them.
        ...(comparison.normalized_views?.limitations ?? []),
      ],
      evidenceLinks: [leftId, rightId],
    },
  );
  return { comparison, evidence };
}

export const compareFunctionSnapshotsWithEvidence = (
  left: FunctionSnapshot,
  right: FunctionSnapshot,
  request: FunctionComparisonRequest = {},
) =>
  finishComparison(
    compareFunctionSnapshotsWithEvidenceSteps(left, right, request),
  );
