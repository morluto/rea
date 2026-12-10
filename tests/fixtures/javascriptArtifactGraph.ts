import type {
  AnalyzedJavaScriptArtifactFile,
  JavaScriptArtifactAnalysis,
} from "../../src/application/javascript/JavaScriptArtifactAnalysisTypes.js";
import { JavaScriptJsonDocuments } from "../../src/application/javascript/JavaScriptJsonDocuments.js";
import { completeJavaScriptAnalysisSteps } from "../../src/application/javascript/JavaScriptAnalysisControl.js";
import { buildImmutableJavaScriptArtifactGraphSteps } from "../../src/application/javascript/JavaScriptArtifactGraphBuilder.js";
import type { JavaScriptApplicationGraph } from "../../src/domain/javascript/javascriptApplicationGraph.js";

/** Drive the production immutable application graph builder for boundary tests. */
export const immutableArtifactGraph = (
  ...args: Parameters<typeof buildImmutableJavaScriptArtifactGraphSteps>
): Promise<JavaScriptApplicationGraph> =>
  completeJavaScriptAnalysisSteps(
    buildImmutableJavaScriptArtifactGraphSteps(...args),
  ).then(({ graph }) => graph);

/** Build a static graph analysis fixture with fresh empty observations. */
export const artifactAnalysisFixture = (
  entries: readonly AnalyzedJavaScriptArtifactFile[],
  packages: JavaScriptArtifactAnalysis["packages"] = [],
): JavaScriptArtifactAnalysis => ({
  jsonDocuments: new JavaScriptJsonDocuments(),
  files: entries,
  packages,
  json_modules: [],
  html_scripts: [],
  html_inline_scripts: [],
  source_maps: [],
  visited_ast_nodes: 0,
  findings: 0,
  modules: 0,
  parse_failures: 0,
  limitations: [],
});
