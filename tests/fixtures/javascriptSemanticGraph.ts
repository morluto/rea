import { createJavaScriptSemanticGraphProjection } from "../../src/application/javascript/JavaScriptSemanticGraphBuilder.js";
import type { JavaScriptArtifactFile } from "../../src/domain/javascript/javascriptArtifactFiles.js";
import type { JavaScriptSemanticIr } from "../../src/domain/javascript/javascriptSemanticIr.js";
import { analyzeJavaScriptSemantics } from "../../src/domain/javascript/javascriptSemanticAnalysis.js";

const SHA256 = "a".repeat(64);

export const semanticFile = (
  path: string,
  value: string,
  sha256 = SHA256,
  container = SHA256,
): JavaScriptArtifactFile => ({
  path,
  container_sha256: container,
  sha256,
  bytes: Buffer.byteLength(value),
  inventory_artifact_id: `art_${sha256}`,
  kind: "javascript",
  unpacked: false,
  text: { included: true, value },
});

export const graphForJavaScript = (
  source: string,
  ir: JavaScriptSemanticIr = analyzeJavaScriptSemantics(source),
  limits: Parameters<typeof createJavaScriptSemanticGraphProjection>[0] = {},
) => {
  const file = semanticFile("app.js", source);
  const projection = createJavaScriptSemanticGraphProjection(limits);
  projection.projectFile(file, ir);
  return projection.finish(SHA256, {
    graph_id: `jag_${"b".repeat(64)}`,
    nodes: [],
  });
};
