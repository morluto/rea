import { artifactFamilyClusteringResultSchema } from "../artifactFamilyClustering.js";
import { completeSummaryView } from "./analysisViewBase.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

const readReport = createAnalysisViewResultReader(
  artifactFamilyClusteringResultSchema,
);

/** Summarize computed facts; row arrays remain in the complete retained parent. */
export const projectArtifactFamilyClusteringView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Clustering supports summary; use evidence-json to read complete rows.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  return completeSummaryView(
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
  );
};
