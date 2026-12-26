import { z } from "zod";
import { analysisDetailCompleteDefaultSchema } from "./analysisDetail.js";

import { absoluteLocalPathStringSchema } from "../domain/localPath.js";
import { bundleComparisonInputSchema } from "../domain/bundleComparison.js";

import { prefixedDigestSchema } from "./../domain/digests.js";
import { nativeDocumentNameSchema } from "../domain/native/nativeDocument.js";
import {
  EVIDENCE_LINK_INSPECTION_LIMIT,
  EVIDENCE_RECORD_SELECTION_LIMIT,
  EVIDENCE_SUMMARY_SELECTION_LIMIT,
  evidenceLinkStatusFilterSchema,
  evidenceLinkTraversalSchema,
  evidenceRecordFiltersSchema,
} from "../domain/evidenceRecordSummary.js";
import { residualUnknownSchema } from "../domain/residualUnknown.js";

export const evidenceProcedureFilterGuidance =
  "procedure_address matches only analyze_function and annotate_native_function. Copy native_dossier.procedure_address exactly. For other records, omit procedure_address and filter by operation or evidence_id.";

export const getEvidenceBundleInputSchema = z.strictObject({
  detail: z
    .enum(["complete", "summary", "records", "links"])
    .default("complete"),
  compact: z.boolean().optional(),
  filters: evidenceRecordFiltersSchema.optional(),
  offset: z
    .int()
    .nonnegative()
    .optional()
    .describe(
      "summary, records or links: first matching row to return; default 0. Summary returns every match when neither offset nor limit is supplied.",
    ),
  limit: z
    .int()
    .positive()
    .optional()
    .describe(
      `summary: maximum metadata rows, default ${String(EVIDENCE_SUMMARY_SELECTION_LIMIT)} when paging is selected. records: maximum complete records, default ${String(EVIDENCE_RECORD_SELECTION_LIMIT)}. links: maximum link rows, default ${String(EVIDENCE_LINK_INSPECTION_LIMIT)}.`,
    ),
  traversal: evidenceLinkTraversalSchema
    .optional()
    .describe(
      "links only: direct (default) reads the selected records' own links; retained-closure also follows retained links.",
    ),
  linked_evidence_id: prefixedDigestSchema("ev")
    .optional()
    .describe(
      "links only: return direct links to this exact Evidence ID, including when that target is missing here. Source filters and outgoing traversal still select the examined records; this does not follow incoming links transitively.",
    ),
  link_status: evidenceLinkStatusFilterSchema
    .optional()
    .describe(
      "links only: rows to return, default all with linked_evidence_id, otherwise missing. Counts cover target-matching links before this status filter.",
    ),
});

const contextDocument = nativeDocumentNameSchema.min(1).optional();

export const navigationContextInputSchema = z.strictObject({
  document: contextDocument,
});

export const addressContextInputSchema = z.strictObject({
  address: z.string().min(1),
  document: contextDocument,
});

export const importEvidenceBundleInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute local path to the Evidence bundle or selected analysis snapshot.",
  ),
  snapshot: z
    .boolean()
    .optional()
    .describe(
      "Set true to validate an analysis snapshot and import its historical Evidence. Omit for a standalone bundle.",
    ),
});

export const bundleComparisonMcpInputSchema =
  bundleComparisonInputSchema.extend({
    detail: analysisDetailCompleteDefaultSchema.describe(
      "Omit or use complete for every recorded change. summary returns counts and bundle digests and retains the complete comparison.",
    ),
    left_bundle_path: absoluteLocalPathStringSchema.describe(
      "Absolute local filesystem path to the left Evidence bundle.",
    ),
    right_bundle_path: absoluteLocalPathStringSchema.describe(
      "Absolute local filesystem path to the right Evidence bundle.",
    ),
  });

export const listUnknownsInputSchema = z.strictObject({
  status: residualUnknownSchema.shape.status.optional(),
  severity: residualUnknownSchema.shape.severity.optional(),
  domain: residualUnknownSchema.shape.domain.optional(),
  offset: z
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .default(0)
    .describe("Zero-based offset in the stable filtered unknown ID order."),
  limit: z
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .optional()
    .describe(
      "Optional maximum number of heads to return. Omit to return every matching head from offset.",
    ),
});

export const verifyUnknownResolutionInputSchema = z.strictObject({
  unknown_id: prefixedDigestSchema("unk"),
});
