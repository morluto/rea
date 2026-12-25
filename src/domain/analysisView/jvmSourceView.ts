import {
  createAnalysisViewProjection,
  sealViewWith,
} from "./analysisViewProjection.js";
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import { jvmSourceSummaryViewResultSchema } from "./summarySchemas/jvmSourceSummarySchema.js";
import { jvmResultSchemas } from "../jvm/jvmAnalysis.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { artifactReportContext } from "./analysisViewCoverage.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";

export const projectJvmSourceView = createSummaryReportProjector(
  jvmResultSchemas.decompile_jvm_artifact,
  "Use summary for the export or evidence-json for the complete source inventory.",
  (parent, view, report) => {
    const {
      target,
      limitations,
      sources,
      dependencies,
      diagnostics,
      ...exported
    } = report;
    const { stdout, stderr, ...outcome } = diagnostics;
    return completeSummaryView(
      {
        ...artifactReportContext(parent, "decompile_jvm_artifact", {
          artifact: target,
          limitations,
        }),
        unknowns: [],
      },
      view,
      {
        ...exported,
        target_bytes: target.bytes,
        source_count: sources.length,
        dependency_count: dependencies.length,
        diagnostics: {
          ...outcome,
          stdout_code_units: stdout.length,
          stderr_code_units: stderr.length,
        },
      },
      sources.length,
    );
  },
);

export const prepareJvmSourceSummary = (view: SummaryAnalysisView) =>
  createAnalysisViewProjection(
    view,
    (parent) => projectJvmSourceView(parent, view),
    sealViewWith(jvmSourceSummaryViewResultSchema),
  );
