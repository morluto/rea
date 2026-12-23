import { inheritedViewLimitations } from "./analysisViewCoverage.js";
import { completeSummaryView, selectedReportView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { byteEntropySchema, type ByteEntropy } from "../native/byteEntropy.js";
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

export const SUMMARY_RUN_LIMIT = 64;

const TOP_RUN_LIMIT = 10;

export const byteEntropyViewRequestSchema = z.strictObject({
  kind: z.literal("byte-entropy"),
  collection: z
    .enum(["blocks", "runs"])
    .describe(
      "blocks: every fixed-size block in window order. runs: adjacent high and low runs in offset order.",
    ),
  offset: z
    .int()
    .nonnegative()
    .default(0)
    .describe(
      "Zero-based index into the collection; continue with coverage.next_offset. A block index is (file_offset - window.offset) / block_size.",
    ),
  limit: z.int().positive().default(256),
});

const byteEntropyContextSchema = byteEntropySchema
  .omit({ blocks: true, runs: true, limitations: true })
  .extend({
    block_count: z.number().int().nonnegative(),
    run_count: z.number().int().nonnegative(),
  });

export const byteEntropySummarySchema = byteEntropyContextSchema.extend({
  runs: byteEntropySchema.shape.runs.describe(
    `The first ${String(SUMMARY_RUN_LIMIT)} runs in offset order; when run_count is larger, page the rest with view {kind:"byte-entropy",collection:"runs",offset:${String(SUMMARY_RUN_LIMIT)}}.`,
  ),
  top_runs: byteEntropySchema.shape.runs.describe(
    `The ${String(TOP_RUN_LIMIT)} longest runs, longest first, ties by offset.`,
  ),
});

export const byteEntropyPageContextSchema = byteEntropyContextSchema;

export const byteEntropyViewItemsSchema = z.union([
  byteEntropySchema.shape.blocks,
  byteEntropySchema.shape.runs,
]);

type EntropyRun = ByteEntropy["runs"][number];

const compareRuns = (a: EntropyRun, b: EntropyRun): number =>
  b.length - a.length || a.offset - b.offset;

const topRuns = (runs: readonly EntropyRun[]): EntropyRun[] => {
  const retained: EntropyRun[] = [];
  for (const run of runs) {
    const last = retained[TOP_RUN_LIMIT - 1];
    if (last !== undefined && compareRuns(run, last) >= 0) continue;
    let index = retained.length;
    while (index > 0 && compareRuns(run, retained[index - 1]!) < 0) index -= 1;
    retained.splice(index, 0, run);
    if (retained.length > TOP_RUN_LIMIT) retained.pop();
  }
  return retained;
};

export const projectByteEntropyView = (
  parent: AnalysisViewParent,
  report: ByteEntropy,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof byteEntropyViewRequestSchema>
  >(admitted, "summary", "byte-entropy");
  if (view === undefined)
    return invalidAnalysisView(
      'Byte entropy Evidence supports the summary view and view {kind:"byte-entropy",collection:"blocks"|"runs",offset,limit}.',
    );
  const context = {
    artifact: report.artifact,
    block_size: report.block_size,
    window: report.window,
    file_entropy: report.file_entropy,
    thresholds: report.thresholds,
    block_count: report.blocks.length,
    run_count: report.runs.length,
  };
  const shared = {
    ...viewParentIdentity(parent, "inspect_byte_entropy"),
    artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
    limitations: [
      ...new Set(inheritedViewLimitations(parent, report.limitations)),
    ].sort(),
    unknowns: [] as string[],
  };
  if (view.kind === "summary")
    return completeSummaryView(
      shared,
      view,
      {
        ...context,
        // sample-cap: run_count reports the full total and the retained view pages the rest.
        runs: report.runs.slice(0, SUMMARY_RUN_LIMIT),
        top_runs: topRuns(report.runs),
      },
      report.blocks.length,
    );
  const details = { entropy: context };
  const owner = itemsPageOwner(
    shared.parent_evidence_id,
    `byte entropy ${view.collection}`,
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
    view.collection === "blocks" ? select(report.blocks) : select(report.runs);
  if (!selected.ok) return selected;
  return selectedReportView(shared, view, details, selected.value);
};
