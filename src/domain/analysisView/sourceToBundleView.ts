import { completeSummaryView, selectedReportView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import {
  sourceToBundleComparisonResultSchema,
  type SourceToBundleComparisonItem,
} from "../javascript/sourceToBundleComparisonSchemas.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { readSourceToBundleReport } from "./sourceToBundleReport.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { matchingViewFields, pickFields } from "./selectViewRows.js";
import {
  itemsPageOwner,
  selectByteBoundedViewRowsWithSingleRowFallbackSteps,
  type ByteBoundedPageOwner,
} from "./byteBoundedViewRows.js";
import { createRowByteBudget } from "./analysisViewPageBudget.js";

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

type SourceToBundleView = z.output<typeof sourceToBundleViewRequestSchema>;
type Items = z.output<typeof sourceToBundleViewItemsSchema>;
const ROWS_PER_CHECKPOINT = 128;

function* candidatePage(
  mappings: readonly SourceToBundleComparisonItem[],
  view: Extract<SourceToBundleView, { collection: "candidates" }>,
  matches: ((row: SourceToBundleComparisonItem) => boolean) | undefined,
  owner: ByteBoundedPageOwner,
) {
  const budget = createRowByteBudget(owner.envelope, "retain");
  const fields = view.fields ?? ["current_node_kind", "score", "confidence"];
  const rows: Items = [];
  let total = 0;
  for (const [source_index, row] of mappings.entries()) {
    if (source_index > 0 && source_index % ROWS_PER_CHECKPOINT === 0) yield;
    if (matches !== undefined && !matches(row)) continue;
    const start = Math.max(0, view.offset - total);
    const end = Math.min(
      row.candidates.length,
      start + view.limit - rows.length,
    );
    total += row.candidates.length;
    if (start >= end || !budget.canAdmitMore()) continue;
    const mapped = new Set<string>();
    for (const [index, id] of row.current_node_ids.entries()) {
      if (index > 0 && index % ROWS_PER_CHECKPOINT === 0) yield;
      mapped.add(id);
    }
    for (
      let candidate_index = start;
      candidate_index < end && budget.canAdmitMore();
      candidate_index++
    ) {
      if (
        candidate_index > start &&
        (candidate_index - start) % ROWS_PER_CHECKPOINT === 0
      )
        yield;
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
      if (!budget.admit(item)) break;
      rows.push(item);
    }
  }
  return { rows, total };
}

export function* projectSourceToBundleViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView | SourceToBundleView>(
    admitted,
    "summary",
    "source-to-bundle",
  );
  if (view === undefined)
    return invalidAnalysisView(
      "Source-to-bundle comparisons support summary and source-to-bundle pages",
    );
  const parsed = yield* readSourceToBundleReport(parent);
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
  if (view.kind === "summary") {
    yield;
    return completeSummaryView(shared, view, context);
  }
  const matches = matchingViewFields<z.output<typeof mapping>>([
    ["source_path", view.source_paths],
    ["mapping_id", view.mapping_ids],
    ["status", view.statuses],
  ]);
  const deliver = (page: { rows: Items; total: number }) =>
    selectedReportView(shared, view, context, page);
  const owner = itemsPageOwner(
    shared.parent_evidence_id,
    `source-to-bundle ${view.collection}`,
    { ...shared, kind: view.kind, view, ...context },
  );
  if (view.collection === "mappings") {
    const fields = view.fields ?? [
      "status",
      "confidence",
      "source_sha256",
      "source_language",
      "candidate_count",
      "mapped_node_count",
    ];
    const page = yield* selectByteBoundedViewRowsWithSingleRowFallbackSteps(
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
      ROWS_PER_CHECKPOINT,
    );
    yield;
    return deliver(page);
  }
  const page = yield* candidatePage(report.items, view, matches, owner);
  yield;
  return deliver(page);
}

export const projectSourceToBundleView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectSourceToBundleViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
