import { z } from "zod";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { pickFields } from "./analysisView/selectViewRows.js";
import { evidenceSchema, validateAnalysisProfileProvider } from "./evidence.js";
import { JSON_STRING_CHUNK_CODE_UNITS } from "./jsonStringByteLength.js";
import { canonicalJsonDigestSteps } from "./canonicalJsonDigestSteps.js";
import { equalJsonText } from "./jsonSerialization.js";
import {
  EVIDENCE_INSPECTION_CHECKPOINT_INTERVAL,
  evidenceBundleSummarySchema,
  evidenceLinkInspectionSchema,
  evidenceRecordSelectionSchema,
  type EvidenceBundleSummary,
  type EvidenceLinkInspection,
  type EvidenceRecordSelection,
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

const recordFields = {
  evidence_id: true,
  parameters: true,
  caller_input_path: true,
  caller_input_paths: true,
  raw_result: true,
  normalized_result: true,
  relationship_coverage: true,
  locations: true,
  evidence_links: true,
} as const;
const record = z.strictObject(evidenceSchema.shape);
const recordGroup = record
  .omit(recordFields)
  .superRefine(validateAnalysisProfileProvider);
const recordPayload = record.pick(recordFields);
const groupKeys = Object.keys(recordGroup.shape);
const payloadKeys = Object.keys(recordPayload.shape);

export const compactEvidenceRecordSelectionSchema =
  evidenceRecordSelectionSchema
    .extend({
      kind: z.literal("evidence-record-selection-compact"),
      groups: z.array(recordGroup),
      records: z.array(
        recordPayload.extend({ group: referenceSchema.shape.group }),
      ),
    })
    .refine(({ records, groups }) =>
      records.every(({ group }) => group < groups.length),
    );

const splitMetadata = <Row extends { evidence_id: string }>({
  evidence_id,
  ...fields
}: Row) => ({ fields, payload: { evidence_id } });

function* groupRows<Row, Fields extends Record<string, JsonValue>, Payload>(
  rows: readonly Row[],
  kind: string,
  compactKind: string,
  split: (row: Row) => { fields: Fields; payload: Payload },
) {
  if (rows.length < 2) return;
  const measure = createJsonValueByteSizer();
  let repeatedBytes = 0;
  let groupingBytes =
    measure({ kind: compactKind, groups: [] }) - measure({ kind });
  const indexes = new Map<string, number>();
  const groups: Fields[] = [];
  const references: (Payload & { group: number })[] = [];
  for (const row of rows) {
    const { fields, payload } = split(row);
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
    references.push({ ...payload, group });
    if (references.length % EVIDENCE_INSPECTION_CHECKPOINT_INTERVAL === 0)
      yield;
  }
  return repeatedBytes > groupingBytes ? { groups, references } : undefined;
}

export type EvidenceInspectionPage =
  | EvidenceBundleSummary
  | EvidenceLinkInspection
  | EvidenceRecordSelection
  | z.infer<typeof compactEvidenceRecordSelectionSchema>
  | z.infer<typeof compactEvidenceBundleSummarySchema>
  | z.infer<typeof compactEvidenceLinkInspectionSchema>;

export function* compactEvidencePageSteps(
  page:
    | EvidenceBundleSummary
    | EvidenceLinkInspection
    | EvidenceRecordSelection,
): Generator<void, EvidenceInspectionPage> {
  if (page.kind === "evidence-record-selection") {
    const kind = compactEvidenceRecordSelectionSchema.shape.kind.value;
    const grouped = yield* groupRows(page.records, page.kind, kind, (row) => ({
      fields: pickFields(row, groupKeys) as z.infer<typeof recordGroup>,
      payload: pickFields(row, payloadKeys) as z.infer<typeof recordPayload>,
    }));
    if (!grouped) return page;
    return {
      ...page,
      kind,
      groups: grouped.groups,
      records: grouped.references,
    };
  }
  if (page.kind === "evidence-bundle-summary") {
    const kind = compactEvidenceBundleSummarySchema.shape.kind.value;
    const grouped = yield* groupRows(
      page.records,
      page.kind,
      kind,
      splitMetadata,
    );
    if (!grouped) return page;
    return {
      ...page,
      kind,
      groups: grouped.groups,
      records: grouped.references,
    };
  }
  const kind = compactEvidenceLinkInspectionSchema.shape.kind.value;
  const grouped = yield* groupRows(page.rows, page.kind, kind, splitMetadata);
  if (!grouped) return page;
  return { ...page, kind, groups: grouped.groups, rows: grouped.references };
}
