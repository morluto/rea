import { z } from "zod";
import { artifactComparisonResultSchema } from "../artifactComparison.js";
import { ok } from "../result.js";
import {
  completeSummaryView,
  viewResultBaseFields,
} from "./analysisViewBase.js";
import {
  boundedViewLimitations,
  byteBoundedItemsPage,
} from "./analysisViewCoverage.js";
import { createReportProjector } from "./analysisViewParent.js";
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

export const artifactComparisonViewRequestSchema = z.strictObject({
  kind: z.literal("artifact-comparison"),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(64),
});

export const artifactComparisonPageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  artifact: z.null(),
  kind: z.literal("artifact-comparison"),
  parent_operation: z.literal("compare_artifacts"),
  view: artifactComparisonViewRequestSchema,
  status: artifactComparisonResultSchema.shape.status,
  items: artifactComparisonResultSchema.shape.changes,
  byte_limited: z.boolean(),
});

export const projectArtifactComparisonView = createReportProjector(
  artifactComparisonResultSchema,
  ["summary", "artifact-comparison"],
  "Use summary for counts, artifact-comparison for change rows, or evidence-json for the complete comparison.",
  (
    parent,
    view:
      | SummaryAnalysisView
      | z.output<typeof artifactComparisonViewRequestSchema>,
    report,
  ) => {
    const context = {
      ...viewParentIdentity(parent, "compare_artifacts"),
      artifact: null,
      limitations: boundedViewLimitations(parent, report.limitations),
      unknowns: [],
    };
    if (view.kind === "summary")
      return completeSummaryView(context, view, {
        status: report.status,
        counts: report.summary,
        left_manifest_id: report.left_manifest_id,
        right_manifest_id: report.right_manifest_id,
        retained_changes: report.changes.length,
      });
    const envelope = {
      ...context,
      kind: view.kind,
      view,
      status: report.status,
    };
    const page = selectByteBoundedViewRows(
      report.changes,
      view,
      { matches: undefined, project: (row) => row },
      byteBoundedItemsPageOwner(
        parent.evidenceId,
        "artifact comparison",
        envelope,
      ),
    );
    if (!page.ok) return page;
    return ok(byteBoundedItemsPage(envelope, page.value));
  },
);
