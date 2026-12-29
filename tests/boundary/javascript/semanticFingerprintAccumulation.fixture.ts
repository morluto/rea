import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  createJavaScriptSemanticGraphProjection,
  projectJavaScriptSemanticFileSteps,
} from "../../../src/application/javascript/JavaScriptSemanticGraphBuilder.js";
import type { JavaScriptArtifactFile } from "../../../src/domain/javascript/javascriptArtifactFiles.js";
import { analyzeJavaScriptSemantics } from "../../../src/domain/javascript/javascriptSemanticAnalysis.js";
import { resolveJavaScriptSemanticEvidence } from "../../support/javascriptSemanticGraphFixture.js";

const count = 30_000;
assert.throws(
  () => [0].push(...Array.from({ length: count }, () => 0)),
  RangeError,
  "The fixture must exceed V8's call argument capacity",
);

const source = "(()=>{});\n".repeat(count);
const sha256 = createHash("sha256").update(source).digest("hex");
const file: JavaScriptArtifactFile = {
  path: "entry.mjs",
  container_sha256: sha256,
  sha256,
  bytes: Buffer.byteLength(source),
  inventory_artifact_id: `art_${sha256}`,
  kind: "javascript",
  unpacked: false,
  text: { included: true, value: source },
};
const ir = analyzeJavaScriptSemantics(source);
assert.equal(ir.callables.length, count);
assert.equal(ir.functionFingerprints.length, count);

const project = (mode: string) => {
  const projection = createJavaScriptSemanticGraphProjection({
    totalNodes: count + 1,
    fileNodes: count + 1,
  });
  if (mode === "direct") projection.projectFile(file, ir);
  else {
    const steps = projectJavaScriptSemanticFileSteps(
      file,
      ir,
      projection.remainingFileCapacity(),
    );
    let step = steps.next();
    while (!step.done) step = steps.next();
    projection.adoptFileProjection(step.value);
  }
  return projection.finish(sha256, { graph_id: `jag_${sha256}`, nodes: [] });
};

for (const mode of ["direct", "transferred"]) {
  const graph = project(mode);
  const functions = graph.nodes.filter(({ kind }) => kind === "function");
  assert.equal(functions.length, count, mode);
  assert.equal(graph.fingerprints.length, count, mode);
  assert.deepEqual(
    new Set(graph.fingerprints.map((item) => item.function_node_id)),
    new Set(functions.map(({ node_id }) => node_id)),
    mode,
  );
  assert.equal(
    new Set(graph.fingerprints.map((item) => item.fingerprint_id)).size,
    count,
    mode,
  );
  assert.equal(graph.coverage.truncated, false, mode);
  for (const line of [1, count]) {
    const callable = functions.find(
      ({ identity }) => identity.source_range?.start.line === line,
    );
    const fingerprint = graph.fingerprints.find(
      (item) => item.function_node_id === callable?.node_id,
    );
    assert.ok(fingerprint, `${mode} line ${String(line)}`);
    assert.partialDeepStrictEqual(
      resolveJavaScriptSemanticEvidence(graph, fingerprint.evidence),
      {
        state: "observed",
        authority: "ast-static-analysis",
        artifact: { available: true, sha256 },
        location: {
          available: true,
          value: {
            kind: "source-range",
            source: "entry.mjs",
            start: { line },
          },
        },
      },
      mode,
    );
  }
}
