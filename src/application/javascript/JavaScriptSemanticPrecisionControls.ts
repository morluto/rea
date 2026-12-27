import type { AnalysisParameterLimit } from "../../domain/analysisSettings.js";
import { semanticCoverageResourceLimits } from "../../domain/javascript/javascriptSemanticCoverage.js";
import { semanticPrecisionControls } from "../../domain/javascript/javascriptSemanticResourceLimits.js";
import type { AnalyzedJavaScriptArtifactFile } from "./JavaScriptArtifactAnalysisTypes.js";

export const javaScriptSemanticPrecisionControls = (
  files: readonly AnalyzedJavaScriptArtifactFile[],
): AnalysisParameterLimit[] => {
  const byParameter = new Map<string, AnalysisParameterLimit>();
  for (const { javascript, semantic } of files) {
    for (const control of javascript?.analysis_coverage?.examination.controls ??
      [])
      byParameter.set(control.parameter, control);
    if (semantic === null) continue;
    const { coverage } = semantic.ir;
    for (const control of semanticPrecisionControls(
      semanticCoverageResourceLimits(coverage),
      [],
      coverage.precision,
    ))
      byParameter.set(control.parameter, control);
  }
  return [...byParameter.values()].sort((left, right) =>
    left.parameter < right.parameter
      ? -1
      : left.parameter > right.parameter
        ? 1
        : 0,
  );
};
