import { z } from "zod";
import {
  artifactComparisonReportHeaderSchema,
  artifactComparisonResultSchema,
  type ArtifactComparisonResult,
} from "../artifactComparison.js";
import { ok } from "../result.js";
import {
  completeSummaryView,
  viewResultBaseFields,
} from "./analysisViewBase.js";
import {
  boundedViewLimitations,
  byteBoundedItemsPage,
} from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createReportArrayReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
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

type ArtifactComparisonView =
  | SummaryAnalysisView
  | z.output<typeof artifactComparisonViewRequestSchema>;

const readArtifactComparison = createReportArrayReader<
  "changes",
  ArtifactComparisonResult
>({
  schema: artifactComparisonResultSchema,
  header: artifactComparisonReportHeaderSchema,
  field: "changes",
  row: artifactComparisonResultSchema.shape.changes.element,
});

function* projectArtifactComparisonViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<ArtifactComparisonView>(
    admitted,
    "summary",
    "artifact-comparison",
  );
  if (view === undefined)
    return invalidAnalysisView(
      "Use summary for counts, artifact-comparison for change rows, or evidence-json for the complete comparison.",
    );
  const result = yield* readArtifactComparison(parent);
  if (!result.ok) return result;
  const report = result.value;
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
}

export function* prepareArtifactComparisonProjector(
  parent: AnalysisViewParent,
  view: ArtifactComparisonView,
) {
  if (parent.operation !== "compare_artifacts") return undefined;
  const result = yield* projectArtifactComparisonViewSteps(parent, view);
  yield;
  return () => result;
}

export const projectArtifactComparisonView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectArtifactComparisonViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
