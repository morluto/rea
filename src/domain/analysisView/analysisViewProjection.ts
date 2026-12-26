import type { AnalysisError } from "../analysisErrorBase.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import { prefixedDigestSchema } from "../digests.js";
import { ANALYSIS_EVIDENCE_PREDICATE } from "../evidence.js";
import { NATIVE_FUNCTION_MATCHING_PREDICATE } from "../native/functionMatching.js";
import { err, ok, type Result } from "../result.js";
import { admitAnalysisViewData } from "./analysisViewDataAdmission.js";
import { analysisViewInputError } from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import type { AnalysisViewRequest } from "./analysisViewRequest.js";
import type {
  AnalysisViewResult,
  UnsignedAnalysisView,
} from "./analysisViewResult.js";
import {
  isRetainedViewOperation,
  RETAINED_VIEW_OPERATIONS,
  type RetainedViewParentEvidence,
} from "./retainedViewOperations.js";

export interface AnalysisViewProjection {
  admitInlineEvidence(value: unknown): Result<void, AnalysisError>;
  project(
    parent: AnalysisViewParent,
    evidenceJsonPageBytes: number,
  ): Result<UnsignedAnalysisView, AnalysisError>;
  seal(projection: UnsignedAnalysisView): AnalysisViewResult;
}

export const sealViewWith =
  (schema: {
    parse(value: unknown): AnalysisViewResult;
  }): AnalysisViewProjection["seal"] =>
  (projection) =>
    schema.parse({
      ...projection,
      view_digest: digestCanonicalValue(projection, "Analysis view"),
    });

const parentEvidenceIdSchema = prefixedDigestSchema("ev");

const parentEvidencePredicates = {
  analysis: ANALYSIS_EVIDENCE_PREDICATE,
  "function-matching": NATIVE_FUNCTION_MATCHING_PREDICATE,
  any: undefined,
} as const satisfies Record<RetainedViewParentEvidence, string | undefined>;

export const admitAnalysisViewParent = (
  parent: AnalysisViewParent,
  view: AnalysisViewRequest,
): Result<AnalysisViewParent, AnalysisError> => {
  if (!parentEvidenceIdSchema.safeParse(parent.evidenceId).success)
    return err(
      analysisViewInputError([
        {
          path: ["source"],
          reason: "invalid_format",
          message: "Parent Evidence ID is not a digest-backed identifier.",
        },
      ]),
    );
  const expectedPredicate = isRetainedViewOperation(parent.operation)
    ? parentEvidencePredicates[
        RETAINED_VIEW_OPERATIONS[parent.operation].parentEvidence
      ]
    : undefined;
  if (
    expectedPredicate !== undefined &&
    parent.predicateType !== expectedPredicate
  )
    return err(
      analysisViewInputError([
        {
          path: ["source", "predicate_type"],
          reason: "invalid_value",
          expected: expectedPredicate,
          message: `${parent.operation} requires ${expectedPredicate} Evidence; received ${parent.predicateType}.`,
        },
      ]),
    );
  const includeParentFacts =
    view.kind === "summary" ||
    ("collection" in view && view.collection === "summary") ||
    view.kind === "cyclonedx";
  return ok(
    includeParentFacts ? parent : { ...parent, referenceParentFacts: true },
  );
};

export const createAnalysisViewProjection = (
  view: AnalysisViewRequest,
  project: AnalysisViewProjection["project"],
  seal: AnalysisViewProjection["seal"],
  admitInlineEvidence: AnalysisViewProjection["admitInlineEvidence"] = (
    value,
  ) => admitAnalysisViewData(value, true),
): AnalysisViewProjection => ({
  admitInlineEvidence,
  seal,
  project(parent, bytes) {
    const admitted = admitAnalysisViewParent(parent, view);
    return admitted.ok ? project(admitted.value, bytes) : admitted;
  },
});
