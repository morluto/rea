import { z } from "zod";
import {
  evidenceBundleSummarySchema,
  evidenceLinkInspectionSchema,
  type EvidenceBundleSummary,
  type EvidenceLinkInspection,
} from "./evidenceRecordSummary.js";
import type { JsonValue } from "./jsonValue.js";
import { jsonValueByteLength } from "./jsonValueByteLength.js";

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

const groupRows = <Row extends { evidence_id: string }>(
  rows: readonly Row[],
) => {
  if (rows.length < 2) return;
  const indexes = new Map<string, number>();
  const groups: Omit<Row, "evidence_id">[] = [];
  const references = rows.map(({ evidence_id, ...fields }) => {
    const key = JSON.stringify(fields);
    let group = indexes.get(key);
    if (group === undefined) {
      group = groups.length;
      groups.push(fields);
      indexes.set(key, group);
    }
    return { evidence_id, group };
  });
  return groups.length === rows.length ? undefined : { groups, references };
};

const smallerPage = <Plain extends JsonValue, Compact extends JsonValue>(
  page: Plain,
  compact: Compact,
): Plain | Compact => {
  const bytes = jsonValueByteLength(page);
  return jsonValueByteLength(compact, bytes) < bytes ? compact : page;
};

export const compactEvidencePage = (
  page: EvidenceBundleSummary | EvidenceLinkInspection,
):
  | EvidenceBundleSummary
  | EvidenceLinkInspection
  | z.infer<typeof compactEvidenceBundleSummarySchema>
  | z.infer<typeof compactEvidenceLinkInspectionSchema> => {
  if (page.kind === "evidence-bundle-summary") {
    const grouped = groupRows(page.records);
    if (!grouped) return page;
    return smallerPage(page, {
      ...page,
      kind: "evidence-bundle-summary-compact" as const,
      groups: grouped.groups,
      records: grouped.references,
    });
  }
  const grouped = groupRows(page.rows);
  if (!grouped) return page;
  return smallerPage(page, {
    ...page,
    kind: "evidence-link-inspection-compact" as const,
    groups: grouped.groups,
    rows: grouped.references,
  });
};
