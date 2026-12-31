import {
  artifactIdForContent,
  occurrenceIdForLocation,
  artifactEdgeId,
  artifactGraphDigest,
  artifactManifestId,
} from "../artifactIdentity.js";
import { afterEach, expect, it, vi } from "vitest";
import * as canonicalOrdering from "../canonicalOrdering.js";
import { ARTIFACT_COMPARISON_EXAMPLE } from "../../contracts/artifactComparisonExample.js";
import {
  artifactInventoryResultSchema,
  type ArtifactInventoryResult,
} from "../artifactGraph.js";
import { freezeJsonSnapshot } from "../immutableJson.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";
import {
  artifactInventoryViewRequestSchema,
  projectArtifactInventoryView,
} from "./artifactInventoryView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { changedEvidenceSubject } from "../../../tests/fixtures/evidenceSubject.js";
import { sealAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { nuitkaInventoryParent } from "../../../tests/fixtures/nuitkaInventoryAnalysisView.js";

const carrier = ARTIFACT_COMPARISON_EXAMPLE.left;
const fixtureManifest = (inventory: ArtifactInventoryResult) => {
  const graph = artifactGraphDigest({
    nodes: inventory.nodes,
    occurrences: inventory.occurrences,
    edges: inventory.edges,
    contradictions: inventory.integrity_contradictions,
  });
  return {
    ...inventory.manifest,
    node_count: inventory.nodes.length,
    occurrence_count: inventory.occurrences.length,
    edge_count: inventory.edges.length,
    graph_sha256: graph,
    manifest_id: artifactManifestId(inventory.manifest.root_artifact_id, graph),
  };
};

const freshInventory = (version: "current" | "historical" = "current") => {
  const inventory = artifactInventoryResultSchema.parse(
    carrier.normalized_result,
  );
  const root = inventory.occurrences[0]!;
  if (version === "historical") delete root.relationship_coverage;
  const rootNode = inventory.nodes[0]!;
  root.artifact_kind = "container";
  root.artifact_format = "zip";
  rootNode.format = "zip";
  const sha256 = "1".repeat(64);
  const child = {
    ...root,
    occurrence_id: occurrenceIdForLocation({
      rootArtifactId: rootNode.artifact_id,
      logicalPath: "child.txt",
      entryKind: "file",
    }),
    artifact_id: artifactIdForContent(sha256),
    parent_occurrence_id: root.occurrence_id,
    logical_path: "child.txt",
    artifact_kind: "resource" as const,
    artifact_format: "file" as const,
    declared_size: 2,
    limitations: [...root.limitations],
  };
  inventory.nodes.push({
    ...rootNode,
    artifact_id: child.artifact_id,
    sha256,
    format: "file",
    size: 2,
    content_state: "embedded",
    limitations: [...rootNode.limitations],
  });
  inventory.nodes.sort((left, right) =>
    left.artifact_id < right.artifact_id
      ? -1
      : left.artifact_id > right.artifact_id
        ? 1
        : 0,
  );
  inventory.occurrences.push(child);
  const edge = {
    ordinal: 0,
    parent_artifact_id: rootNode.artifact_id,
    relation: "contains" as const,
    occurrence_id: child.occurrence_id,
    producer: null,
  };
  inventory.edges.push({ ...edge, edge_id: artifactEdgeId(edge, child) });
  inventory.manifest = { ...fixtureManifest(inventory), root_format: "zip" };
  return inventory;
};
const parent = (normalizedResult: unknown): AnalysisViewParent => ({
  predicateType: carrier.predicate_type,
  evidenceId: carrier.evidence_id,
  operation: "inventory_artifact",
  subject: changedEvidenceSubject(carrier.subject, {
    format: "zip",
    architecture: null,
  }),
  normalizedResult,
  sealedResult: true,
  limitations: [],
});
const page = (source: AnalysisViewParent, view: unknown) => {
  const result = projectArtifactInventoryView(
    source,
    artifactInventoryViewRequestSchema.parse(view),
  );
  if (!result.ok) throw result.error;
  if (!("items" in result.value)) throw new Error("Expected an inventory page");
  return result.value;
};
afterEach(() => vi.restoreAllMocks());

it("fits sorted archive members to the page budget and resumes without losing rows", () => {
  const inventory = freshInventory();
  const [root, child] = inventory.occurrences;
  const rootArtifactId = inventory.manifest.root_artifact_id;
  const folder = Array.from({ length: 2 }, () => "a".repeat(200)).join("/");
  const wideFolder = [
    folder,
    ...Array.from({ length: 38 }, () => "z".repeat(200)),
  ].join("/");
  const members = Array.from({ length: 640 }, (_, index) => {
    const directory = index < 500 ? folder : wideFolder;
    const logicalPath = `${directory}/${String(index).padStart(3, "0")}.txt`;
    return {
      ...child!,
      logical_path: logicalPath,
      declared_size: index,
      compressed_size:
        index === 123 ? 11 : index === 42 || index === 222 ? 24 : null,
      occurrence_id: occurrenceIdForLocation({
        rootArtifactId,
        logicalPath,
        entryKind: "file",
      }),
    };
  });
  inventory.occurrences = [root!, ...members];
  inventory.edges = members
    .map((member, ordinal) => {
      const edge = {
        ...inventory.edges[0]!,
        occurrence_id: member.occurrence_id,
        ordinal,
      };
      return { ...edge, edge_id: artifactEdgeId(edge, member) };
    })
    .sort((left, right) =>
      left.edge_id < right.edge_id ? -1 : left.edge_id > right.edge_id ? 1 : 0,
    );
  inventory.manifest = fixtureManifest(inventory);
  const source = parent(freezeJsonSnapshot(inventory));
  const request = {
    kind: "inventory",
    collection: "occurrences",
    path_globs: ["**"],
    order_by: { field: "declared_size", direction: "descending" },
    limit: members.length / 4,
    offset: 0,
  };
  const rank = vi.spyOn(canonicalOrdering, "sortedPrefix");
  const first = page(source, request);
  expect(first.byte_limited).toBe(true);
  expect(first.coverage).toMatchObject({
    next_offset: first.items.length,
    total: members.length,
  });
  const covered = page(source, {
    ...request,
    offset: 1,
    limit: 1,
    fields: ["logical_path"],
  });
  expect(covered.items).toMatchObject([
    { logical_path: members.at(-2)!.logical_path },
  ]);
  expect(covered.coverage).toMatchObject({
    next_offset: 2,
    total: members.length,
  });
  expect(rank).toHaveBeenCalledOnce();
  const second = page(source, {
    ...request,
    offset: first.coverage.next_offset,
    limit: members.length,
  });
  for (const result of [first, second]) {
    expect(
      Buffer.byteLength(JSON.stringify(sealAnalysisView(result))),
    ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  }
  expect(second.coverage).toMatchObject({
    exhausted: true,
    next_offset: null,
    total: members.length,
  });
  expect(
    [...first.items, ...second.items].map((row) =>
      "occurrence_id" in row ? row.occurrence_id : undefined,
    ),
  ).toEqual(members.toReversed().map((member) => member.occurrence_id));

  const smaller = members[4]!;
  const larger = members[9]!;
  const selected = {
    ...request,
    logical_paths: [larger.logical_path, smaller.logical_path],
    fields: ["logical_path"],
    limit: 1,
  };
  for (const [order_by, expected] of [
    [request.order_by, larger],
    [{ field: "compressed_size", direction: "descending" }, smaller],
    [request.order_by, larger],
    [{ field: "declared_size", direction: "ascending" }, smaller],
  ] as const) {
    expect(page(source, { ...selected, order_by })).toMatchObject({
      items: [{ logical_path: expected.logical_path }],
      coverage: { total: 2, next_offset: 1 },
    });
  }

  for (const [direction, indices] of [
    ["ascending", [42, 222, 0, 1]],
    ["descending", [222, 123, 0, 1]],
  ] as const) {
    const shallow = page(source, {
      ...request,
      order_by: { field: "compressed_size", direction },
      offset: 1,
      limit: 4,
      fields: ["logical_path"],
    });
    expect(shallow.items).toMatchObject(
      indices.map((index) => ({ logical_path: members[index]!.logical_path })),
    );
    expect(shallow.coverage).toMatchObject({
      examined: 4,
      exhausted: false,
      next_offset: 5,
      total: members.length,
    });
  }
  const exhausted = page(source, { ...request, offset: members.length + 1 });
  expect(exhausted.items).toEqual([]);
  expect(exhausted.coverage).toMatchObject({
    exhausted: true,
    next_offset: null,
    total: members.length,
  });
});

it.each(["node_count", "occurrence_count", "edge_count"] as const)(
  "rejects inventory views whose retained members exceed %s",
  (count) => {
    const inventory = freshInventory();
    inventory.manifest[count] -= 1;
    const result = projectArtifactInventoryView(
      parent(inventory),
      artifactInventoryViewRequestSchema.parse({
        kind: "inventory",
        collection: "nodes",
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        issues: [
          {
            path: ["source"],
            reason: "invalid_value",
            message: expect.stringMatching(/members.*manifest.*counts/iu),
          },
        ],
      },
    });
  },
);

it("intersects and deduplicates exact occurrence IDs and paths before paging in source order", () => {
  const inventory = freshInventory();
  const [root, child] = inventory.occurrences;
  if (root === undefined || child === undefined)
    throw new Error("Expected root and child occurrences");
  const source = parent(freezeJsonSnapshot(inventory));
  const selection = {
    kind: "inventory",
    collection: "occurrences",
    occurrence_ids: [
      child.occurrence_id,
      root.occurrence_id,
      child.occurrence_id,
    ],
    logical_paths: [child.logical_path, root.logical_path],
    limit: 1,
  };
  const first = page(source, { ...selection, fields: [] });
  expect(first.items).toEqual([
    {
      occurrence_id: root.occurrence_id,
      artifact_id: root.artifact_id,
      parent_occurrence_id: root.parent_occurrence_id,
    },
  ]);
  expect(first.coverage).toMatchObject({
    total: 2,
    examined: 1,
    next_offset: 1,
  });
  const next = page(source, {
    ...selection,
    fields: ["logical_path"],
    offset: 1,
  });
  expect(next.items).toEqual([
    {
      occurrence_id: child.occurrence_id,
      artifact_id: child.artifact_id,
      parent_occurrence_id: root.occurrence_id,
      logical_path: child.logical_path,
    },
  ]);
  expect(next.coverage).toMatchObject({
    total: 2,
    examined: 1,
    next_offset: null,
  });
  expect(
    page(source, {
      ...selection,
      occurrence_ids: [root.occurrence_id],
      logical_paths: [child.logical_path],
    }).items,
  ).toEqual([]);

  const request = { kind: "inventory", collection: "occurrences" };
  expect(
    page(source, {
      ...request,
      logical_paths: [child.logical_path, child.logical_path],
    }).items,
  ).toEqual([child]);
  expect(
    page(source, {
      ...request,
      entry_kinds: [child.entry_kind],
      offset: 1,
    }).items,
  ).toEqual([child]);
  expect(page(source, { ...selection, fields: [] })).toEqual(first);
});

it("pages all exact Unicode path matches in the order of the validated inventory", () => {
  const inventory = freshInventory();
  const child = inventory.occurrences[1]!;
  const rootArtifactId = inventory.manifest.root_artifact_id;
  const bmp = "\uE000.txt";
  const supplementary = "\u{10000}.txt";
  const member = (logicalPath: string, duplicateOrdinal?: number) => ({
    ...child,
    logical_path: logicalPath,
    occurrence_id: occurrenceIdForLocation({
      rootArtifactId,
      logicalPath,
      entryKind: "file",
      ...(duplicateOrdinal === undefined ? {} : { duplicateOrdinal }),
    }),
  });
  const first = member(supplementary);
  const second = member(supplementary, 1);
  inventory.occurrences.push(
    second,
    member(bmp),
    ...Array.from({ length: 24 }, (_, index) =>
      member(`other/${String(index)}`),
    ),
    first,
  );
  inventory.manifest.occurrence_count = inventory.occurrences.length + 1;

  const source = parent(freezeJsonSnapshot(inventory));
  const selection = {
    kind: "inventory",
    collection: "occurrences",
    fields: ["logical_path"],
  };
  const checked = (logical_paths: string[], offset = 0, limit = 64) =>
    page(source, { ...selection, logical_paths, offset, limit });

  const narrow = checked([supplementary], 1, 1);
  expect(narrow.items).toMatchObject([{ occurrence_id: second.occurrence_id }]);
  expect(narrow.coverage).toMatchObject({ total: 2, next_offset: null });

  const broad = checked([
    supplementary,
    bmp,
    supplementary,
    ...Array.from({ length: 24 }, (_, index) => `missing/${String(index)}`),
  ]);
  expect(broad.items).toMatchObject([
    { logical_path: bmp },
    { occurrence_id: first.occurrence_id },
    { occurrence_id: second.occurrence_id },
  ]);
  expect(broad.source_complete).toBe(false);
});

it("pages repeated paths and entry kinds in inventory order", () => {
  const inventory = freshInventory();
  const [root, child] = inventory.occurrences;
  const copies = [1, 2].map((ordinal) => {
    const occurrence = {
      ...child!,
      occurrence_id: occurrenceIdForLocation({
        rootArtifactId: inventory.manifest.root_artifact_id,
        logicalPath: child!.logical_path,
        entryKind: child!.entry_kind,
        duplicateOrdinal: ordinal,
      }),
    };
    const edge = {
      ...inventory.edges[0]!,
      occurrence_id: occurrence.occurrence_id,
      ordinal,
    };
    inventory.edges.push({
      ...edge,
      edge_id: artifactEdgeId(edge, occurrence),
    });
    return occurrence;
  });
  inventory.occurrences.push(...copies);
  inventory.edges.sort((a, b) =>
    a.edge_id < b.edge_id ? -1 : a.edge_id > b.edge_id ? 1 : 0,
  );
  inventory.manifest = fixtureManifest(inventory);
  const source = parent(freezeJsonSnapshot(inventory));

  const request = {
    kind: "inventory",
    collection: "occurrences",
    logical_paths: [
      child!.logical_path,
      ".",
      child!.logical_path,
      "absent.txt",
    ],
    limit: 2,
  };
  const first = page(source, request);
  expect(first.items).toEqual([root, child]);
  expect(first.coverage).toMatchObject({ total: 4, next_offset: 2 });
  const second = page(source, { ...request, offset: 2 });
  expect(second.items).toEqual(copies);
  expect(second.coverage).toMatchObject({ total: 4, next_offset: null });

  const kinds = {
    kind: "inventory",
    collection: "occurrences",
    entry_kinds: ["file", "file"],
    offset: 2,
    limit: 2,
  };
  const byKind = page(source, kinds);
  expect(byKind.items).toEqual(copies);
  expect(byKind.coverage).toMatchObject({ total: 4, next_offset: null });
  expect(page(source, { ...kinds, offset: 0 }).items).toEqual([root, child]);
});

it("keeps an explicitly empty occurrence ID selection empty", () => {
  expect(
    page(parent(freshInventory()), {
      kind: "inventory",
      collection: "occurrences",
      occurrence_ids: [],
    }).items,
  ).toEqual([]);
});

it("fetches only selected content identities and fields, in canonical node order", () => {
  const inventory = freshInventory();
  const selected = inventory.nodes.slice(0, 2);
  const result = page(parent(inventory), {
    kind: "inventory",
    collection: "nodes",
    artifact_ids: [...selected].reverse().map((row) => row.artifact_id),
    fields: ["sha256", "size"],
  });
  expect(result.items).toEqual(
    selected.map((row) => ({
      artifact_id: row.artifact_id,
      sha256: row.sha256,
      size: row.size,
    })),
  );
  expect(
    page(parent(inventory), {
      kind: "inventory",
      collection: "nodes",
      artifact_ids: [selected[0]!.artifact_id],
      fields: [],
    }).items,
  ).toEqual([{ artifact_id: selected[0]!.artifact_id }]);
  expect(
    page(parent(inventory), {
      kind: "inventory",
      collection: "nodes",
      artifact_ids: [],
    }).items,
  ).toEqual([]);
});

it("does not fabricate a selected field absent from the owning report", () => {
  const inventory = freshInventory();
  expect(
    page(parent(inventory), {
      kind: "inventory",
      collection: "occurrences",
      fields: ["format_metadata"],
      limit: 1,
    }).items,
  ).toEqual([
    {
      occurrence_id: inventory.occurrences[0]!.occurrence_id,
      artifact_id: inventory.occurrences[0]!.artifact_id,
      parent_occurrence_id: inventory.occurrences[0]!.parent_occurrence_id,
    },
  ]);
  expect(() =>
    artifactInventoryViewRequestSchema.parse({
      kind: "inventory",
      collection: "nodes",
      fields: ["logical_path"],
    }),
  ).toThrow(
    expect.objectContaining({
      issues: [
        expect.objectContaining({ path: ["fields", 0], code: "invalid_value" }),
      ],
    }),
  );
});

it("reads absent historical relationship coverage as unknown without changing the retained row", () => {
  const inventory = freezeJsonSnapshot(freshInventory("historical"));
  expect(
    page(parent(inventory), {
      kind: "inventory",
      collection: "occurrences",
      fields: ["relationship_coverage"],
      limit: 1,
    }).items,
  ).toMatchObject([{ relationship_coverage: "unknown" }]);
  expect(inventory.occurrences[0]).not.toHaveProperty("relationship_coverage");
});

it("does not reuse validation for a mutable object carrying a forged sealing flag", () => {
  const inventory = freshInventory();
  const source = parent(inventory);
  page(source, { kind: "inventory", collection: "nodes", fields: [] });
  inventory.manifest.graph_sha256 = "0".repeat(64);
  expect(() =>
    page(source, { kind: "inventory", collection: "nodes", fields: [] }),
  ).toThrow(
    expect.objectContaining({
      _tag: "AnalysisInputError",
      issues: [
        expect.objectContaining({ path: ["source"], reason: "invalid_value" }),
      ],
    }),
  );
});

it("reuses immutable facts while binding each view to its current Evidence identity", () => {
  const inventory = freezeJsonSnapshot(freshInventory());
  const first = parent(inventory);
  const parse = vi.spyOn(artifactInventoryResultSchema, "parse");
  const projected = page(first, {
    kind: "inventory",
    collection: "occurrences",
    limit: 1,
  });
  expect(projected.items[0]).toBe(inventory.occurrences[0]);
  const next = { ...first, evidenceId: `ev_${"f".repeat(64)}` };
  expect(
    page(next, {
      kind: "inventory",
      collection: "nodes",
      artifact_ids: [inventory.nodes[0]!.artifact_id],
      fields: [],
    }).inventory_evidence_ids,
  ).toEqual([next.evidenceId]);
  expect(parse).toHaveBeenCalledOnce();
  const subject = next.subject;
  if (subject === undefined || subject.identity.kind !== "file")
    throw new Error("Expected a subject");
  expect(() =>
    page(
      {
        ...next,
        subject: changedEvidenceSubject(subject, { sha256: "f".repeat(64) }),
      },
      { kind: "inventory", collection: "nodes" },
    ),
  ).toThrow(
    expect.objectContaining({
      _tag: "AnalysisInputError",
      issues: [
        expect.objectContaining({ path: ["source"], reason: "invalid_value" }),
      ],
    }),
  );
  expect(() =>
    page(
      { ...next, operation: "inspect_artifact" },
      { kind: "inventory", collection: "nodes" },
    ),
  ).toThrow(
    expect.objectContaining({
      _tag: "AnalysisInputError",
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: ["source", "normalized_result", "inspection_id"],
          reason: "missing_argument",
        }),
      ]),
    }),
  );
});

it("includes hash status counts in a windows-prefetch summary", () => {
  const inventory = freshInventory();
  const prefetch = parent(inventory);
  if (prefetch.subject === undefined) throw new Error("Expected a subject");
  inventory.manifest = {
    ...inventory.manifest,
    root_format: "windows-prefetch",
  };
  inventory.occurrences[0]!.artifact_format = "windows-prefetch";
  inventory.nodes[0]!.format = "windows-prefetch";
  const graph = artifactGraphDigest({
    nodes: inventory.nodes,
    occurrences: inventory.occurrences,
    edges: inventory.edges,
    contradictions: inventory.integrity_contradictions,
  });
  inventory.manifest = {
    ...inventory.manifest,
    graph_sha256: graph,
    manifest_id: artifactManifestId(inventory.manifest.root_artifact_id, graph),
  };
  const result = projectArtifactInventoryView(
    {
      ...prefetch,
      subject: changedEvidenceSubject(prefetch.subject, {
        format: "windows-prefetch",
      }),
    },
    analysisViewRequestSchema.parse({ kind: "summary" }),
  );
  if (!result.ok) throw result.error;
  if (!("summary" in result.value))
    throw new Error("Expected a summary result");
  expect(result.value.summary).toMatchObject({
    available_hash_status_counts: expect.any(Object),
  });
});
const nuitkaParent = nuitkaInventoryParent;

const nuitkaSummary = (source: AnalysisViewParent) => {
  const result = projectArtifactInventoryView(source, {
    kind: "summary",
  } as never);
  if (!result.ok) throw result.error;
  if (!("summary" in result.value)) throw new Error("Expected a summary");
  return result.value.summary as Record<string, unknown>;
};

it("39 projects Nuitka summary counts from retained inventory facts without recounting", () => {
  const summary = nuitkaSummary(nuitkaParent());
  expect(summary.nuitka).toEqual({
    layout_family: "kax-kay-stream",
    carrier: "appended-tail",
    compile_mode: "onefile",
    member_count: 0,
    limitation_count: summary.limitation_count,
    scope: "root",
    subject_count: 1,
    nuitka_version: "2.5.1",
    python_version: "3.11.0",
    entry_module: "package.main",
    payload_size: 4096,
    archive_mode: "single-stream",
    checksum_layout: "with-crc32",
    module_count: 2,
    constant_count: 2,
    unattributed_blob_count: 0,
    module_listing_status: "complete",
    constant_decoding_status: "partial",
    protection: "open-source",
  });
});

it("39 keeps the basic Nuitka summary when only root metadata is retained", () => {
  const summary = nuitkaSummary(parent(freshInventory()));
  expect(summary.nuitka).toBeUndefined();
});

it("40 pages nuitka_modules in module_ref source order with exact name selection", () => {
  const source = nuitkaParent();
  const first = page(source, {
    kind: "inventory",
    collection: "nuitka_modules",
  });
  expect(
    first.items.map((row) => (row as { module_ref: number }).module_ref),
  ).toEqual([0, 1]);
  expect(first.coverage).toMatchObject({ total: 2, next_offset: null });
  const selected = page(source, {
    kind: "inventory",
    collection: "nuitka_modules",
    module_names: ["package.main", "package.main", "absent"],
    limit: 1,
  });
  expect(
    selected.items.map((row) => (row as { module_name: string }).module_name),
  ).toEqual(["package.main"]);
  expect(selected.coverage).toMatchObject({ total: 1, next_offset: null });
  expect(
    page(source, {
      kind: "inventory",
      collection: "nuitka_modules",
      module_refs: [1],
    }).items,
  ).toMatchObject([{ module_ref: 1, module_name: "helper" }]);
});

it("40 keeps module identity fields on empty field selection and returns empty sets for empty filters", () => {
  const source = nuitkaParent();
  expect(
    page(source, {
      kind: "inventory",
      collection: "nuitka_modules",
      module_refs: [],
      fields: [],
    }).items,
  ).toEqual([]);
  expect(
    page(source, {
      kind: "inventory",
      collection: "nuitka_modules",
      module_refs: [1],
      fields: ["module_name"],
    }).items,
  ).toEqual([
    {
      module_ref: 1,
      owner_occurrence_id: expect.any(String),
      module_name: "helper",
    },
  ]);
});

it("41 pages nuitka_constants in (module_ref,index) order with value-kind selection", () => {
  const source = nuitkaParent();
  expect(
    page(source, { kind: "inventory", collection: "nuitka_constants" }).items,
  ).toMatchObject([
    { module_ref: 0, index: 0, decoded: "complete" },
    { module_ref: 1, index: 0, decoded: "partial" },
  ]);
  expect(
    page(source, {
      kind: "inventory",
      collection: "nuitka_constants",
      value_kinds: ["container"],
      decoded_statuses: ["partial"],
      fields: ["module_ref", "index", "value"],
    }).items,
  ).toEqual([
    {
      module_ref: 1,
      index: 0,
      value: {
        value_kind: "container",
        container_kind: "tuple",
        element_count: 2,
      },
    },
  ]);
  expect(
    page(source, {
      kind: "inventory",
      collection: "nuitka_constants",
      module_refs: [0],
      value_kinds: ["container"],
    }).items,
  ).toEqual([]);
});

it("42 rejects Nuitka collections when Evidence retains no Nuitka facts", () => {
  const source = parent(freshInventory());
  for (const collection of ["nuitka_modules", "nuitka_constants"]) {
    const result = projectArtifactInventoryView(source, {
      kind: "inventory",
      collection,
      offset: 0,
      limit: 1,
    } as never);
    expect(result).toMatchObject({
      ok: false,
      error: { issues: [{ path: ["view"] }] },
    });
  }
  expect(() =>
    artifactInventoryViewRequestSchema.parse({
      kind: "inventory",
      collection: "nuitka_blob",
    }),
  ).toThrow(
    expect.objectContaining({
      issues: [
        expect.objectContaining({
          path: ["collection"],
          code: "invalid_union",
        }),
      ],
    }),
  );
});

it("43 returns an empty page with the matched total beyond the last Nuitka record", () => {
  const source = nuitkaParent();
  const result = page(source, {
    kind: "inventory",
    collection: "nuitka_modules",
    offset: 5,
  });
  expect(result.items).toEqual([]);
  expect(result.coverage).toMatchObject({
    total: 2,
    examined: 0,
    exhausted: true,
  });
  expect(
    page(source, {
      kind: "inventory",
      collection: "nuitka_constants",
      offset: 5,
    }).coverage,
  ).toMatchObject({ total: 2, examined: 0, exhausted: true });
});

it("44 inlines Nuitka caveats and retained limitations for partial, unknown, and protected facts", () => {
  const source = nuitkaParent({
    module_listing: {
      status: "unknown",
      examined_count: 0,
      limitations: [],
    },
  });
  const result = projectArtifactInventoryView(source, {
    kind: "inventory",
    collection: "nuitka_modules",
    offset: 0,
    limit: 1,
  } as never);
  if (!result.ok) throw result.error;
  expect(result.value.unknowns).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/module listing is unknown/iu),
      expect.stringMatching(/constant content is withheld|protection/iu),
      expect.stringMatching(/partially decoded|undecoded/iu),
    ]),
  );
  expect(result.value.limitations).toContain(
    "one constant value was partially decoded",
  );
});
