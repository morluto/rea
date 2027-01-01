import type {
  AnalyzedJavaScriptArtifactFile,
  JavaScriptArtifactAnalysis,
} from "../../src/application/javascript/JavaScriptArtifactAnalysisTypes.js";
import { JavaScriptJsonDocuments } from "../../src/application/javascript/JavaScriptJsonDocuments.js";
import { completeJavaScriptAnalysisSteps } from "../../src/application/javascript/JavaScriptAnalysisControl.js";
import { buildImmutableJavaScriptArtifactGraphSteps } from "../../src/application/javascript/JavaScriptArtifactGraphBuilder.js";
import type { JavaScriptApplicationGraph } from "../../src/domain/javascript/javascriptApplicationGraph.js";

export const immutableArtifactGraph = (
  ...args: Parameters<typeof buildImmutableJavaScriptArtifactGraphSteps>
): Promise<JavaScriptApplicationGraph> =>
  completeJavaScriptAnalysisSteps(
    buildImmutableJavaScriptArtifactGraphSteps(...args),
  ).then(({ graph }) => graph);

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
  html_event_handlers: [],
  source_maps: [],
  visited_ast_nodes: 0,
  findings: 0,
  modules: 0,
  parse_failures: 0,
  limitations: [],
});
