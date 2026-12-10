import { completeSummaryView, selectedReportView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { sourceToBundleComparisonResultSchema } from "../javascript/sourceToBundleComparisonSchemas.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { matchingViewFields, pickFields } from "./selectViewRows.js";
import {
  itemsPageOwner,
  measureByteBoundedRows,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";

const mapping = sourceToBundleComparisonResultSchema.shape.items.element;
const candidate = mapping.shape.candidates.element;
const identity = mapping
  .pick({ mapping_id: true, source_path: true })
  .extend({ source_index: z.number().int().nonnegative() });
const mappingRow = mapping
  .omit({ candidates: true, current_node_ids: true })
  .extend({
    source_index: identity.shape.source_index,
    candidate_count: z.number().int().nonnegative(),
    mapped_node_count: z.number().int().nonnegative(),
  });
const candidateRow = candidate.extend({
  ...identity.shape,
  candidate_index: z.number().int().nonnegative(),
  mapped: z.boolean(),
});
const page = {
  kind: z.literal("source-to-bundle"),
  source_paths: z.array(z.string()).optional(),
  mapping_ids: z.array(mapping.shape.mapping_id).optional(),
  statuses: z.array(mapping.shape.status).optional(),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().default(64),
};
/** Select completed mapping facts or their candidate relationships without reclassifying a subset. */
export const sourceToBundleViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    z.strictObject({
      ...page,
      collection: z.literal("mappings"),
      fields: z.array(mappingRow.keyof()).optional(),
    }),
    z.strictObject({
      ...page,
      collection: z.literal("candidates"),
      fields: z.array(candidateRow.keyof()).optional(),
    }),
  ],
);
export const sourceToBundleViewItemsSchema = z.union([
  z.array(
    mappingRow
      .partial()
      .required({ mapping_id: true, source_path: true, source_index: true }),
  ),
  z.array(
    candidateRow.partial().required({
      mapping_id: true,
      source_path: true,
      source_index: true,
      candidate_index: true,
      current_node_id: true,
      mapped: true,
    }),
  ),
]);
export const sourceToBundleViewContextSchema =
  sourceToBundleComparisonResultSchema
    .pick({
      comparison_id: true,
      reference: true,
      application: true,
      scoring: true,
      summary: true,
      evidence_links: true,
    })
    .extend({
      source_coverage: sourceToBundleComparisonResultSchema.shape.coverage,
      unmapped_current_node_count: z.number().int().nonnegative(),
    });

const checkedReport = createAnalysisViewResultReader(
  sourceToBundleComparisonResultSchema,
);
/** Page facts owned by a complete comparison; page exhaustion does not upgrade source coverage. */
export const projectSourceToBundleView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof sourceToBundleViewRequestSchema>
  >(admitted, "summary", "source-to-bundle");
  if (view === undefined)
    return invalidAnalysisView(
      "Source-to-bundle comparisons support summary and source-to-bundle pages",
    );
  const parsed = checkedReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const {
    items: _items,
    unmapped_current_node_ids,
    coverage: source_coverage,
    limitations: _limitations,
    ...facts
  } = report;
  const context = {
    ...facts,
    source_coverage,
    unmapped_current_node_count: unmapped_current_node_ids.length,
  };
  const shared = {
    ...viewParentIdentity(parent, "compare_source_to_bundle"),
    artifact: null,
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns: [
      "Candidate correspondence is not behavioral equivalence. Exhausting a selected page does not establish absence outside the examined inputs.",
    ],
  };
  if (view.kind === "summary")
    return completeSummaryView(shared, view, context);
  const matches = matchingViewFields<z.output<typeof mapping>>([
    ["source_path", view.source_paths],
    ["mapping_id", view.mapping_ids],
    ["status", view.statuses],
  ]);
  const fields =
    view.fields ??
    (view.collection === "mappings"
      ? [
          "status",
          "confidence",
          "source_sha256",
          "source_language",
          "candidate_count",
          "mapped_node_count",
        ]
      : ["current_node_kind", "score", "confidence"]);
  const owner = {
    ...itemsPageOwner(
      shared.parent_evidence_id,
      `source-to-bundle ${view.collection}`,
      { ...shared, kind: view.kind, view, ...context },
    ),
    allowOversizedSingleton: true,
  };
  if (view.collection === "mappings") {
    const page = selectByteBoundedViewRows(
      report.items,
      view,
      {
        matches,
        project: (row, source_index) => ({
          ...pickFields(
            {
              ...row,
              source_index,
              candidate_count: row.candidates.length,
              mapped_node_count: row.current_node_ids.length,
            },
            fields,
          ),
          mapping_id: row.mapping_id,
          source_path: row.source_path,
          source_index,
        }),
      },
      owner,
    );
    if (!page.ok) return page;
    return selectedReportView(shared, view, context, page.value);
  }
  const page =
    measureByteBoundedRows<
      Extract<
        z.output<typeof sourceToBundleViewItemsSchema>[number],
        { candidate_index: number }
      >
    >(owner);
  if (!page.ok) return page;
  const { rows, admit, isByteLimited, tooLarge } = page.value;
  let total = 0;
  for (const [source_index, row] of report.items.entries()) {
    if (matches !== undefined && !matches(row)) continue;
    const start = Math.max(0, view.offset - total);
    const end = Math.min(
      row.candidates.length,
      start + view.limit - rows.length,
    );
    total += row.candidates.length;
    if (start >= end || isByteLimited()) continue;
    const mapped = new Set(row.current_node_ids);
    for (
      let candidate_index = start;
      candidate_index < end;
      candidate_index++
    ) {
      const candidate = row.candidates[candidate_index]!;
      const item = {
        ...pickFields(candidate, fields),
        mapping_id: row.mapping_id,
        source_path: row.source_path,
        source_index,
        candidate_index,
        current_node_id: candidate.current_node_id,
        mapped: mapped.has(candidate.current_node_id),
      };
      if (!admit(item)) return tooLarge();
      if (isByteLimited()) break;
    }
  }
  return selectedReportView(shared, view, context, { rows, total });
};
