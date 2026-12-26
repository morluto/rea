import { completeSummaryView, selectedReportView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import {
  rawInventorySchema,
  type RawInventory,
} from "../native/rawInventory.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  itemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";

export const SUMMARY_RAW_INVENTORY_ROW_LIMIT = 32;

export const rawInventoryViewRequestSchema = z.strictObject({
  kind: z.literal("raw-inventory"),
  collection: z
    .enum(["candidates", "ranges"])
    .describe(
      "candidates: signature matches and verified compressed streams in offset order. ranges: the partition of the examined range into candidate, zero and unexplained ranges.",
    ),
  offset: z
    .int()
    .nonnegative()
    .default(0)
    .describe(
      "Zero-based index into the collection; continue with coverage.next_offset.",
    ),
  limit: z.int().positive().default(256),
});

const rawInventoryContextSchema = rawInventorySchema
  .omit({ candidates: true, ranges: true, limitations: true })
  .extend({
    candidate_count: z.number().int().nonnegative(),
    range_count: z.number().int().nonnegative(),
  });

export const rawInventorySummarySchema = rawInventoryContextSchema.extend({
  candidates: rawInventorySchema.shape.candidates.describe(
    `The first ${String(SUMMARY_RAW_INVENTORY_ROW_LIMIT)} candidates in offset order; when candidate_count is larger, page the rest with view {kind:"raw-inventory",collection:"candidates",offset:${String(SUMMARY_RAW_INVENTORY_ROW_LIMIT)}}.`,
  ),
  ranges: rawInventorySchema.shape.ranges.describe(
    `The first ${String(SUMMARY_RAW_INVENTORY_ROW_LIMIT)} ranges in offset order; when range_count is larger, page the rest with view {kind:"raw-inventory",collection:"ranges",offset:${String(SUMMARY_RAW_INVENTORY_ROW_LIMIT)}}.`,
  ),
});

export const rawInventoryPageContextSchema = rawInventoryContextSchema.omit({
  next_probes: true,
});

export const rawInventoryViewItemsSchema = z.union([
  rawInventorySchema.shape.candidates,
  rawInventorySchema.shape.ranges,
]);

export const projectRawInventoryView = (
  parent: AnalysisViewParent,
  report: RawInventory,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof rawInventoryViewRequestSchema>
  >(admitted, "summary", "raw-inventory");
  if (view === undefined)
    return invalidAnalysisView(
      'Raw inventory Evidence supports the summary view and view {kind:"raw-inventory",collection:"candidates"|"ranges",offset,limit}.',
    );
  const { candidates, ranges, limitations, next_probes, ...facts } = report;
  const context = {
    ...facts,
    candidate_count: candidates.length,
    range_count: ranges.length,
  };
  const shared = {
    ...viewParentIdentity(parent, "inspect_raw_inventory"),
    artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
    limitations: [...new Set([...parent.limitations, ...limitations])].sort(),
    unknowns: [] as string[],
  };
  if (view.kind === "summary")
    return completeSummaryView(shared, view, {
      ...context,
      next_probes,
      // sample-cap: candidate_count reports the full total and the retained view pages the rest.
      candidates: candidates.slice(0, SUMMARY_RAW_INVENTORY_ROW_LIMIT),
      // sample-cap: range_count reports the full total and the retained view pages the rest.
      ranges: ranges.slice(0, SUMMARY_RAW_INVENTORY_ROW_LIMIT),
    });
  const details = { raw_inventory: context };
  const owner = itemsPageOwner(
    shared.parent_evidence_id,
    `raw inventory ${view.collection}`,
    { ...shared, kind: view.kind, view, ...details },
  );
  const select = <Row>(rows: readonly Row[]) =>
    selectByteBoundedViewRows(
      rows,
      view,
      { matches: undefined, project: (row) => row },
      owner,
    );
  const selected =
    view.collection === "candidates" ? select(candidates) : select(ranges);
  if (!selected.ok) return selected;
  return selectedReportView(shared, view, details, selected.value);
};
