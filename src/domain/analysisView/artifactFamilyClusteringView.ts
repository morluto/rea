import { artifactFamilyClusteringResultSchema } from "../artifactFamilyClustering.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

/** Summarize computed facts; row arrays remain in the complete retained parent. */
export const projectArtifactFamilyClusteringView = createSummaryReportProjector(
  artifactFamilyClusteringResultSchema,
  "Clustering supports summary; use evidence-json to read complete rows.",
  (parent, view, report) =>
    completeSummaryView(
      {
        ...viewParentIdentity(parent, "cluster_artifacts"),
        artifact: null,
        limitations: boundedViewLimitations(parent, report.limitations, []),
        unknowns: [
          "Summary completeness does not upgrade the source inventories' coverage.",
        ],
      },
      view,
      {
        status: report.status,
        counts: report.summary,
        source_coverage: report.coverage,
      },
    ),
);
