import { expect, it } from "vitest";

import type { ArtifactInventorySnapshot } from "../../domain/artifactInventorySnapshot.js";
import { buildImmutableJavaScriptArtifactGraphSteps } from "./JavaScriptArtifactGraphBuilder.js";
import { completeSteps } from "../../../tests/support/completeSteps.js";
import { analyzeArtifactFiles } from "../../../tests/fixtures/javascriptArtifactAnalysis.js";

const HASH = "a".repeat(64);

it("retains resolved source declarations, Unicode spelling and null source positions", async () => {
  const sourceMapText = JSON.stringify({
    version: 3,
    file: "main.js",
    sourceRoot: "../src/",
    sources: ["cafe\u0301.ts", null, "other.ts"],
    sourcesContent: ["export const value = 1;", null, "export {};"],
    names: [],
    mappings: "",
  });
  const { analysis } = await analyzeArtifactFiles({
    files: [
      {
        path: "dist/main.js.map",
        container_sha256: HASH,
        sha256: HASH,
        bytes: Buffer.byteLength(sourceMapText),
        inventory_artifact_id: "artifact_test",
        kind: "source-map",
        unpacked: false,
        text: { included: true, value: sourceMapText },
      },
    ],
    unavailable_relevant_files: [],
    containers: [],
    text_bytes_read: Buffer.byteLength(sourceMapText),
    invalid_utf8_files: 0,
  });
  const originals = analysis.source_maps[0]?.sources;
  const original = originals?.[0];
  expect(originals?.[1]?.reference).toBeNull();
  expect(originals?.[2]?.reference?.resolution).toEqual({
    kind: "artifact-relative",
    path: "src/other.ts",
  });
  expect(original?.reference).toMatchObject({
    source_name: "cafe\u0301.ts",
    source_root: "../src/",
    map_path: "dist/main.js.map",
    resolution: {
      kind: "artifact-relative",
      path: "src/cafe\u0301.ts",
    },
  });
});

it("keeps source-map declarations separate when redacted display names coincide", async () => {
  const sourceMapText = JSON.stringify({
    version: 3,
    file: "main.js",
    sources: [
      "https://fixture:one@cdn.example.test/assets/app.ts",
      "https://fixture:two@cdn.example.test/assets/app.ts",
    ],
    sourcesContent: [null, null],
    names: [],
    mappings: "",
  });
  const file = {
    path: "dist/main.js.map",
    container_sha256: HASH,
    sha256: HASH,
    bytes: Buffer.byteLength(sourceMapText),
    inventory_artifact_id: "artifact_test",
    kind: "source-map" as const,
    unpacked: false,
    text: { included: true as const, value: sourceMapText },
  };
  const fileSet = {
    files: [file],
    unavailable_relevant_files: [],
    containers: [],
    text_bytes_read: file.bytes,
    invalid_utf8_files: 0,
  };
  const { analysis } = await analyzeArtifactFiles(fileSet);
  const snapshot = {
    manifest: {
      root_artifact_id: "artifact_test",
      root_sha256: HASH,
      root_format: "directory",
      manifest_id: `agm_${HASH}`,
      graph_sha256: HASH,
    },
    nodes: [{ artifact_id: "artifact_test", sha256: HASH, size: file.bytes }],
    occurrences: [],
    limitations: [],
    integrity_contradictions: [],
    coverage: { scope: "root", status: "complete" },
  } as unknown as ArtifactInventorySnapshot;
  const { graph } = completeSteps(
    buildImmutableJavaScriptArtifactGraphSteps(snapshot, fileSet, analysis),
  );
  const sourceNodes = graph.nodes.filter(
    (node) => node.kind === "source-module",
  );
  expect(sourceNodes).toHaveLength(2);
  expect(sourceNodes.map((node) => node.observations[0]?.label).sort()).toEqual(
    [
      "https://cdn.example.test/assets/app.ts",
      "https://cdn.example.test/assets/app.ts",
    ],
  );
  expect(new Set(sourceNodes.map((node) => node.node_id)).size).toBe(2);
});
