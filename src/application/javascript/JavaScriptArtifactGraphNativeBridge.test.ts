import { expect, it } from "vitest";

import type { ArtifactInventorySnapshot } from "../../domain/artifactInventorySnapshot.js";
import { compareJavaScriptApplicationVersions } from "../../domain/javascript/javascriptApplicationVersionComparison.js";
import { traceApplicationFeature } from "../../domain/javascript/javascriptFeatureTrace.js";
import { artifactAnalysisFixture } from "../../../tests/fixtures/javascriptArtifactGraph.js";
import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import { completeSteps } from "../../../tests/support/completeSteps.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { buildImmutableJavaScriptArtifactGraphSteps } from "./JavaScriptArtifactGraphBuilder.js";

const ROOT = "a".repeat(64);
const SNAPSHOT = {
  manifest: {
    root_artifact_id: `art_${ROOT}`,
    root_sha256: ROOT,
    root_format: "directory",
    manifest_id: `agm_${ROOT}`,
    graph_sha256: ROOT,
  },
  nodes: [{ artifact_id: `art_${ROOT}`, sha256: ROOT, size: 1 }],
  occurrences: [],
  limitations: [],
  integrity_contradictions: [],
  coverage: { scope: "root", status: "complete" },
} as unknown as ArtifactInventorySnapshot;

const build = (source: string) => {
  const sha256 = sha256Hex(source);
  const file = {
    path: "www/js/app.js",
    container_sha256: ROOT,
    sha256,
    bytes: source.length,
    inventory_artifact_id: `art_${sha256}` as const,
    kind: "javascript" as const,
    unpacked: false,
    text: { included: true as const, value: source },
  };
  const javascript = analyzeJavaScriptStaticSource(source);
  const { graph, electronSummary } = completeSteps(
    buildImmutableJavaScriptArtifactGraphSteps(
      SNAPSHOT,
      {
        files: [file],
        unavailable_relevant_files: [],
        containers: [],
        text_bytes_read: source.length,
        invalid_utf8_files: 0,
      },
      artifactAnalysisFixture([{ file, javascript, semantic: null }]),
    ),
  );
  return {
    graph,
    summary: electronSummary,
    operations: graph.nodes.filter(
      ({ kind }) => kind === "native-bridge-operation",
    ),
  };
};

const callAt = (line: number) =>
  expect.objectContaining({
    value: expect.objectContaining({
      kind: "source-range",
      source: "www/js/app.js",
      start: { line, column: 0 },
    }),
  });

it("projects native bridge operations with their call sites", () => {
  const { graph, summary, operations } = build(
    [
      'cordova.exec(ok, fail, "Camera", "take", []);',
      'cordova.exec(ok, fail, "Camera", "take", [1]);',
      "cordova.exec(ok, fail, 'Camera', action, []);",
      "cordova.exec(ok, fail, 'Camera', action, [1]);",
    ].join("\n"),
  );
  expect(summary).toMatchObject({
    native_bridge: { operations: 4, dynamic_operations: 2 },
    ipc: { operations: 0 },
  });
  expect(
    operations
      .map(({ observations }) =>
        observations.map(({ properties, evidence }) => [
          properties.service,
          properties.action,
          properties.action_expression,
          properties.resolution,
          evidence.state,
          evidence.location,
        ]),
      )
      .sort((left, right) => right.length - left.length),
  ).toEqual([
    [
      ["Camera", "take", null, "literal", "observed", callAt(1)],
      ["Camera", "take", null, "literal", "observed", callAt(2)],
    ],
    [["Camera", null, "action", "dynamic", "observed", callAt(3)]],
    [["Camera", null, "action", "dynamic", "observed", callAt(4)]],
  ]);
  const ids = new Set(operations.map(({ node_id }) => node_id));
  const edges = graph.edges.filter(({ target_node_id }) =>
    ids.has(target_node_id),
  );
  expect(edges).toHaveLength(4);
  expect(new Set(edges.map(({ relation }) => relation))).toEqual(
    new Set(["invokes"]),
  );
});

it("lowers the confidence of a bridge that may have been replaced", () => {
  const { operations } = build(
    'cordova.exec = replacement; cordova.exec(ok, fail, "Camera", "take", []);',
  );
  expect(operations.map(({ observations }) => observations)).toMatchObject([
    [
      {
        properties: { interpretation: "candidate", resolution: "literal" },
        evidence: { state: "inferred", confidence: "low" },
      },
    ],
  ]);
});

it("ends a feature trace at the native bridge operation", () => {
  const { graph, operations } = build(
    'cordova.exec(ok, fail, "Camera", "take", []);',
  );
  const call = graph.edges.find(({ relation }) => relation === "invokes");
  if (call === undefined) throw new Error("Expected a native bridge edge");
  const trace = traceApplicationFeature({
    sourceEvidenceId: `ev_${"1".repeat(64)}`,
    graph,
    nativeEvidence: [],
    seed: {
      kind: "node-id",
      value: call.source_node_id,
      match: "exact",
      case_sensitive: true,
    },
    direction: "outgoing",
  });
  expect(trace.paths).toMatchObject([
    {
      end_node_id: operations[0]?.node_id,
      end_kind: "native-bridge-operation",
      edge_ids: [call.edge_id],
    },
  ]);
});

it("adds no bridge summary or operation without a bridge call", () => {
  const { summary, operations } = build(
    'const exec = (value) => value; exec("cordova");',
  );
  expect(summary).not.toHaveProperty("native_bridge");
  expect(operations).toEqual([]);
});

it("pairs the same literal operation across application versions", () => {
  const side = (evidence: string, source: string) => ({
    evidenceId: `ev_${evidence.repeat(64)}`,
    rootArtifactSha256: ROOT,
    graph: build(source).graph,
  });
  const comparison = compareJavaScriptApplicationVersions({
    left: side(
      "1",
      'cordova.exec(ok, fail, "Camera", "take", []);\ncordova.exec(ok, fail, "Camera", "old", []);',
    ),
    right: side(
      "2",
      'start();\ncordova.exec(ok, fail, "Camera", "take", []);\ncordova.exec(ok, fail, "Camera", action, []);',
    ),
    leftNativeEvidence: [],
    rightNativeEvidence: [],
  });
  expect(
    comparison.items
      .filter(({ node_kind }) => node_kind === "native-bridge-operation")
      .map(({ match }) => match.status)
      .sort(),
  ).toEqual(["matched", "unmatched", "unmatched"]);
});
