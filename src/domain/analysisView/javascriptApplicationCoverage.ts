import { z } from "zod";
import { applicationCoverageSchema } from "../javascript/javascriptApplicationEvidenceSchemas.js";
import type { JavaScriptApplicationAnalysisResult } from "../javascript/javascriptApplicationAnalysis.js";
import { javaScriptSemanticGraphInputSchema } from "../javascript/javascriptSemanticGraphSchemas.js";
import { javaScriptSourceSelectionSchema } from "../javascript/javascriptSourceSelection.js";
import {
  isJavaScriptExportBinding,
  isJavaScriptModuleKind,
} from "../javascript/javascriptModuleUnits.js";
import { javaScriptStaticCoverageSchema } from "../javascript/javascriptStaticCoverage.js";

export const javascriptApplicationSourceCoverageSchema = z.strictObject({
  source_selection: javaScriptSourceSelectionSchema.exactOptional(),
  application: applicationCoverageSchema,
  semantic: javaScriptSemanticGraphInputSchema.shape.coverage.omit({
    families: true,
  }),
  application_unknown_count: z.int().nonnegative(),
  semantic_unknown_count: z.int().nonnegative(),
});

export type JavaScriptApplicationSourceCoverage = z.infer<
  typeof javascriptApplicationSourceCoverageSchema
>;

export function* javascriptApplicationSourceCoverageSteps(
  analysis: JavaScriptApplicationAnalysisResult,
  checkpoint: () => boolean,
): Generator<void, JavaScriptApplicationSourceCoverage> {
  const { families: _families, ...semantic } = analysis.semantic_graph.coverage;
  let applicationUnknownCount = 0;
  for (const node of analysis.graph.nodes) {
    if (checkpoint()) yield;
    if (node.kind === "unknown") applicationUnknownCount += 1;
  }
  return {
    ...(analysis.source_selection === undefined
      ? {}
      : { source_selection: analysis.source_selection }),
    application: analysis.graph.coverage,
    semantic,
    application_unknown_count: applicationUnknownCount,
    semantic_unknown_count: analysis.semantic_graph.unknowns.length,
  };
}

export function* javascriptStaticSourceCoverageSummarySteps(
  analysis: JavaScriptApplicationAnalysisResult,
  cachedModuleCount: number | undefined,
  checkpoint: () => boolean,
) {
  const summary = {
    sources: 0,
    unmeasured_sources: 0,
    syntax: { complete: 0, recovered: 0, failed: 0, "not-examined": 0 },
    semantics: { unknown_sources: 0, unexamined_sources: 0 },
    examination: { complete: 0, limited: 0, "not-examined": 0 },
    electron_applicability: { observed: 0, unknown: 0 },
  };
  let moduleCount = cachedModuleCount ?? 0;
  for (const node of analysis.graph.nodes) {
    if (checkpoint()) yield;
    let moduleUnit =
      cachedModuleCount === undefined && isJavaScriptModuleKind(node.kind);
    for (const observation of node.observations) {
      if (checkpoint()) yield;
      if (moduleUnit && isJavaScriptExportBinding(observation))
        moduleUnit = false;
      if (observation.properties.file_kind !== "javascript") continue;
      summary.sources += 1;
      const parsed = javaScriptStaticCoverageSchema.safeParse(
        observation.properties.analysis_coverage,
      );
      if (!parsed.success) {
        summary.unmeasured_sources += 1;
        continue;
      }
      const coverage = parsed.data;
      summary.syntax[coverage.syntax.status] += 1;
      summary.examination[coverage.examination.status] += 1;
      summary.electron_applicability[coverage.applicability.electron] += 1;
      if (coverage.semantics.unknown_findings === null)
        summary.semantics.unexamined_sources += 1;
      else if (coverage.semantics.uncertainty.length > 0)
        summary.semantics.unknown_sources += 1;
    }
    if (moduleUnit) moduleCount += 1;
  }
  return { moduleCount, staticSources: summary };
}
