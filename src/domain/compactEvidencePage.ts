import { z } from "zod";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { JSON_STRING_CHUNK_CODE_UNITS } from "./jsonStringByteLength.js";
import { canonicalJsonDigestSteps } from "./canonicalJsonDigestSteps.js";
import { equalJsonText } from "./jsonSerialization.js";
import {
  EVIDENCE_INSPECTION_CHECKPOINT_INTERVAL,
  evidenceBundleSummarySchema,
  evidenceLinkInspectionSchema,
  type EvidenceBundleSummary,
  type EvidenceLinkInspection,
} from "./evidenceRecordSummary.js";
import type { JsonValue } from "./jsonValue.js";
import { createJsonValueByteSizer } from "./jsonValueByteLength.js";

const summaryRow = evidenceBundleSummarySchema.shape.records.element;
const linkRow = evidenceLinkInspectionSchema.shape.rows.element;
const referenceSchema = z.strictObject({
  evidence_id: summaryRow.shape.evidence_id,
  group: z.int().nonnegative(),
});

export const compactEvidenceBundleSummarySchema = evidenceBundleSummarySchema
  .extend({
    kind: z.literal("evidence-bundle-summary-compact"),
    groups: z.array(summaryRow.omit({ evidence_id: true })),
    records: z.array(referenceSchema),
  })
  .refine(({ records, groups }) =>
    records.every(({ group }) => group < groups.length),
  );

export const compactEvidenceLinkInspectionSchema = evidenceLinkInspectionSchema
  .extend({
    kind: z.literal("evidence-link-inspection-compact"),
    groups: z.array(linkRow.omit({ evidence_id: true })),
    rows: z.array(referenceSchema),
  })
  .refine(({ rows, groups }) =>
    rows.every(({ group }) => group < groups.length),
  );

function* groupRows<
  Row extends { evidence_id: string } & Record<string, JsonValue>,
>(rows: readonly Row[], kind: string, compactKind: string) {
  if (rows.length < 2) return;
  const measure = createJsonValueByteSizer();
  let repeatedBytes = 0;
  let groupingBytes =
    measure({ kind: compactKind, groups: [] }) - measure({ kind });
  const indexes = new Map<string, number>();
  const groups: Omit<Row, "evidence_id">[] = [];
  const references: z.infer<typeof referenceSchema>[] = [];
  for (const { evidence_id, ...fields } of rows) {
    let bytes = measure(fields, JSON_STRING_CHUNK_CODE_UNITS);
    let key: string;
    if (bytes <= JSON_STRING_CHUNK_CODE_UNITS) {
      key = sha256Hex(JSON.stringify(fields));
    } else {
      const streamed = { bytes: 0 };
      key = yield* canonicalJsonDigestSteps(fields, streamed);
      bytes = streamed.bytes;
    }
    let group = indexes.get(key);
    if (group === undefined) {
      group = groups.length;
      groups.push(fields);
      indexes.set(key, group);
      if (group > 0) groupingBytes++;
    } else {
      if (!equalJsonText(fields, groups[group])) return;
      repeatedBytes += bytes;
    }
    groupingBytes += measure({ group });
    references.push({ evidence_id, group });
    if (references.length % EVIDENCE_INSPECTION_CHECKPOINT_INTERVAL === 0)
      yield;
  }
  return repeatedBytes > groupingBytes ? { groups, references } : undefined;
}

export type EvidenceMetadataPage =
  | EvidenceBundleSummary
  | EvidenceLinkInspection
  | z.infer<typeof compactEvidenceBundleSummarySchema>
  | z.infer<typeof compactEvidenceLinkInspectionSchema>;

export function* compactEvidencePageSteps(
  page: EvidenceBundleSummary | EvidenceLinkInspection,
): Generator<void, EvidenceMetadataPage> {
  if (page.kind === "evidence-bundle-summary") {
    const kind = compactEvidenceBundleSummarySchema.shape.kind.value;
    const grouped = yield* groupRows(page.records, page.kind, kind);
    if (!grouped) return page;
    return {
      ...page,
      kind,
      groups: grouped.groups,
      records: grouped.references,
    };
  }
  const kind = compactEvidenceLinkInspectionSchema.shape.kind.value;
  const grouped = yield* groupRows(page.rows, page.kind, kind);
  if (!grouped) return page;
  return { ...page, kind, groups: grouped.groups, rows: grouped.references };
}
