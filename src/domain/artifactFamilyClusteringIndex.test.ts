import { expect, it } from "vitest";

import type {
  ArtifactInventoryCoverage,
  ArtifactNode,
} from "./artifactGraph.js";
import type { InventorySet } from "./artifactInventoryEvidence.js";
import {
  buildMemberIndex,
  type MemberIndexMember,
} from "./artifactFamilyClusteringIndex.js";
import { selectedArtifactFamilyBudgets } from "./artifactFamilyClusteringLimits.js";
import { AnalysisResourceConstraintError } from "./analysisErrorCore.js";

const artifactNode = (
  id: string,
  format: ArtifactNode["format"],
): ArtifactNode => ({
  artifact_id: id,
  format,
  sha256: "a".repeat(64),
  size: 1,
  media_type: null,
  architecture: null,
  content_state: "materialized",
  limitations: [],
});

const inventorySet = (options: {
  readonly nodes: readonly ArtifactNode[];
  readonly rootArtifactId?: string;
  readonly rootFormat?: InventorySet["manifest"]["root_format"];
  readonly scope?: ArtifactInventoryCoverage["scope"];
}): InventorySet => {
  const root = options.nodes[0];
  if (root === undefined) throw new Error("Inventory requires a root node");
  const rootArtifactId = options.rootArtifactId ?? root.artifact_id;
  return {
    manifest: {
      manifest_id: `manifest_${rootArtifactId}`,
      root_artifact_id: rootArtifactId,
      root_sha256: root.sha256,
      root_format: options.rootFormat ?? "file",
      graph_sha256: "g".repeat(64),
      node_count: options.nodes.length,
      occurrence_count: 1,
      edge_count: 0,
    },
    nodes: options.nodes,
    occurrences: [],
    edges: [],
    integrityContradictions: [],
    limitations: [],
    complete: true,
    coverage: { scope: options.scope ?? "root", status: "complete" },
  };
};

const member = (label: string, inventory: InventorySet): MemberIndexMember => ({
  label,
  evidenceId: `ev_${label}`,
  inventory,
});

it("reports the selected node budget before building the index", () => {
  const nodes = [
    artifactNode("art_a", "directory"),
    artifactNode("art_b", "directory"),
  ];
  const observed = [member("first", inventorySet({ nodes }))];
  const input = {
    observed,
    counted: observed,
    minimum: 2,
    scope: "root" as const,
    uniquenessComplete: true,
  };
  expect(() =>
    buildMemberIndex({
      ...input,
      budgets: selectedArtifactFamilyBudgets({ max_index_nodes: 1 }),
    }),
  ).toThrow(AnalysisResourceConstraintError);
  const index = buildMemberIndex({
    ...input,
    budgets: selectedArtifactFamilyBudgets({ max_index_nodes: 2 }),
  });
  expect(index.nodesExamined).toBe(2);
  expect(index.nodesWithoutByteIdentity).toBe(2);
  expect(index.shared).toEqual([]);
  expect(index.unique).toEqual([]);
});

it("reports working-memory admission separately from delivery", () => {
  const node = artifactNode("art_a", "file");
  const observed = ["first", "second"].map((label) =>
    member(label, inventorySet({ nodes: [node] })),
  );
  const input = {
    observed,
    counted: observed,
    minimum: 2,
    scope: "root" as const,
    uniquenessComplete: true,
  };
  expect(() =>
    buildMemberIndex({
      ...input,
      budgets: selectedArtifactFamilyBudgets({ max_working_bytes: 4096 }),
    }),
  ).toThrow(AnalysisResourceConstraintError);
  const index = buildMemberIndex({
    ...input,
    budgets: selectedArtifactFamilyBudgets({ max_working_bytes: 1024 * 1024 }),
  });
  expect(index.shared).toHaveLength(1);
  expect(index.shared[0]?.observations.map(({ label }) => label)).toEqual([
    "first",
    "second",
  ]);
});

it("counts omitted nodes when no coverage scope settled", () => {
  const counted = [
    member(
      "first",
      inventorySet({
        nodes: [artifactNode("art_directory", "directory")],
      }),
    ),
  ];
  const index = buildMemberIndex({
    observed: [],
    counted,
    minimum: 2,
    scope: null,
    uniquenessComplete: false,
    budgets: selectedArtifactFamilyBudgets(),
  });
  expect(index.shared).toEqual([]);
  expect(index.nodesWithoutByteIdentity).toBe(1);
  expect(index.uniquenessComplete).toBe(false);
});

it("preserves the format union and canonical order within each member group", () => {
  const shared = artifactNode("art_shared", "zip");
  const partial = artifactNode("art_partial", "file");
  const observed = [
    member(
      "🍊",
      inventorySet({ nodes: [shared, partial, artifactNode("art_z", "file")] }),
    ),
    member(
      "\ue000",
      inventorySet({
        nodes: [artifactNode("art_shared", "elf"), partial],
      }),
    ),
    member(
      "alpha",
      inventorySet({ nodes: [shared, artifactNode("art_a", "file")] }),
    ),
  ];
  const input = {
    observed,
    counted: observed,
    minimum: 3,
    scope: "root" as const,
    budgets: selectedArtifactFamilyBudgets(),
  };
  const index = buildMemberIndex({ ...input, uniquenessComplete: true });
  expect(index.shared).toMatchObject([
    {
      artifact_id: "art_shared",
      formats: ["elf", "zip"],
      observations: [{ label: "alpha" }, { label: "\ue000" }, { label: "🍊" }],
      member_count: 3,
    },
  ]);
  expect(index.partiallyShared).toMatchObject([
    { artifact_id: "art_partial", formats: ["file"], member_count: 2 },
  ]);
  expect(index.unique.map(({ artifact_id }) => artifact_id)).toEqual([
    "art_a",
    "art_z",
  ]);
  expect(
    buildMemberIndex({ ...input, uniquenessComplete: false }),
  ).toMatchObject({ unique: [], unresolved: index.unique });
});

it("keeps a manifest-declared directory root out of byte identity claims", () => {
  const root = artifactNode("art_root", "file");
  const observed = ["first", "second"].map((label) =>
    member(
      label,
      inventorySet({
        nodes: [root],
        rootArtifactId: root.artifact_id,
        rootFormat: "directory",
      }),
    ),
  );
  const index = buildMemberIndex({
    observed,
    counted: observed,
    minimum: 2,
    scope: "root",
    uniquenessComplete: true,
    budgets: selectedArtifactFamilyBudgets(),
  });
  expect(index.shared).toEqual([]);
  expect(index.partiallyShared).toEqual([]);
  expect(index.unique).toEqual([]);
  expect(index.nodesWithoutByteIdentity).toBe(2);
});
