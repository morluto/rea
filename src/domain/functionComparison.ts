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

/** Compare two authenticated function snapshots without fuzzy matching. */
export const compareFunctions = (
  left: FunctionSnapshot,
  right: FunctionSnapshot,
): FunctionComparisonResult => {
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
};

/** Publish the typed comparison and its ordered source Evidence links together. */
export const compareFunctionSnapshotsWithEvidence = (
  left: FunctionSnapshot,
  right: FunctionSnapshot,
): { comparison: FunctionComparisonResult; evidence: Evidence } => {
  const comparison = compareFunctions(left, right);
  const leftId = left.evidence.evidence_id;
  const rightId = right.evidence.evidence_id;
  const evidence = createEvidence(
    unknownTarget("derived-from-linked-evidence"),
    FUNCTION_COMPARISON_PROVIDER,
    {
      predicateType: "rea.function-comparison",
      operation: "compare_functions",
      analysisProfile: FUNCTION_COMPARISON_PROFILE,
      parameters: { left_evidence_id: leftId, right_evidence_id: rightId },
      result: comparison,
      confidence: "derived",
      authority: "analyst-inference",
      limitations: comparison.limitations,
      evidenceLinks: [leftId, rightId],
    },
  );
  return { comparison, evidence };
};
