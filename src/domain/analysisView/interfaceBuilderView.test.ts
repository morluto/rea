import { describe, expect, it } from "vitest";
import {
  changedEvidenceSubject,
  UNKNOWN_EVIDENCE_SUBJECT,
} from "../../../tests/fixtures/evidenceSubject.js";
import { freezeJsonSnapshot } from "../immutableJson.js";

import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { evidenceSubject } from "../evidence.js";
import { analysisViewResultSchema } from "./analysisViewResult.js";

const target = "a".repeat(64);
const resourceRoot = {
  caller_path: "/Applications/Keyless.app",
  canonical_path: "/Applications/Keyless.app",
  info_plist_path: "/Applications/Keyless.app/Info.plist",
  layout: "root" as const,
  executable_sha256: null,
};
const evidence = (artifact_path: string) => [
  {
    kind: "interface_builder_resource" as const,
    description: "compiled document",
    location: { address: null, file_offset: null },
    artifact_path,
    artifact_sha256: "b".repeat(64),
  },
];
const node = (id: string, kind: string, document: string) => ({
  id,
  kind,
  name: id,
  location: null,
  attributes: {},
  evidence: evidence(document),
});
const main = "Contents/Resources/Main.nib";
const second = "Contents/Resources/Second.nib";
const document = (relative_path: string) => ({
  relative_path,
  archive_sha256: "b".repeat(64),
  document_kind: "nib" as const,
  object_count: 2,
  connection_count: 1,
  hierarchy_complete: true,
});
const report = (truncated = false) => ({
  target_sha256: target,
  documents: [document(main), document(second)],
  graph: {
    target_sha256: target,
    provider: { id: "rea-ib", version: "1", tool_version: "1" },
    nodes: [
      node("main:root", "scene", main),
      node("main:button", "control", main),
      node("second:root", "scene", second),
    ],
    edges: [
      {
        id: "main:edge",
        from: "main:root",
        to: "main:button",
        relation: "contains",
        resolution: "observed",
        evidence: evidence(main),
        limitations: [],
      },
    ],
    coverage: [
      {
        facet: `objects:${main}`,
        status: "complete",
        reason: null,
        examined: 2,
        omitted: 0,
      },
    ],
    truncated,
  },
  limitations: ["Recognized archive fields only."],
});
const resourceReport = () => {
  const decoded = report();
  return {
    ...decoded,
    target_sha256: null,
    resource_root: resourceRoot,
    graph: { ...decoded.graph, target_sha256: null },
  };
};
const parent = (
  normalizedResult: unknown = report(),
  sha256 = target,
): AnalysisViewParent => ({
  predicateType: "rea.analysis",
  evidenceId: `ev_${"c".repeat(64)}`,
  operation: "decode_interface_builder",
  normalizedResult,
  subject: evidenceSubject({
    name: "Fixture",
    sha256,
    format: "mach-o",
    architecture: "arm64",
    path: "/Applications/Fixture.app/Contents/MacOS/Fixture",
  }),
  limitations: [],
});

describe("Interface Builder immutable interpretation", () => {
  it("checks the current subject even after admitting the sealed graph", () => {
    const source = {
      ...parent(freezeJsonSnapshot(report())),
      sealedResult: true,
    };
    expect(projectAnalysisView(source, { kind: "summary" }).ok).toBe(true);
    const changed = {
      ...source,
      subject: changedEvidenceSubject(source.subject!, {
        sha256: "d".repeat(64),
      }),
    };
    const rejected = projectAnalysisView(changed, { kind: "summary" });
    if (rejected.ok) throw new Error("expected a subject refusal");
    expect(rejected.error).toMatchObject({
      issues: [{ path: ["source", "subject"] }],
    });
  });

  it("revalidates mutable and shallow-frozen imports despite a claimed seal", () => {
    const mutable = report();
    const source = { ...parent(mutable), sealedResult: true };
    expect(projectAnalysisView(source, { kind: "summary" }).ok).toBe(true);
    Object.freeze(mutable);
    mutable.graph.nodes[0]!.name = "";
    expect(projectAnalysisView(source, { kind: "summary" }).ok).toBe(false);
    mutable.graph.nodes[0]!.name = "corrected";
    const corrected = projectAnalysisView(source, {
      kind: "interface-builder",
      collection: "nodes",
      offset: 0,
      limit: 1,
    });
    if (!corrected.ok) throw corrected.error;
    expect(corrected.value).toMatchObject({ items: [{ name: "corrected" }] });
  });

  it("counts matching rows once, preserves their order, and exhausts empty or late pages", () => {
    const decoded = report(true);
    decoded.graph.nodes.splice(1, 0, node("other:middle", "control", second));
    decoded.graph.nodes[0]!.evidence.push(...evidence(main));
    const source = {
      ...parent(freezeJsonSnapshot(decoded)),
      sealedResult: true,
    };
    for (const offset of [0, 1, 2, 20]) {
      const result = projectAnalysisView(source, {
        kind: "interface-builder",
        collection: "nodes",
        document: main,
        offset,
        limit: 1,
      });
      if (!result.ok) throw result.error;
      expect(result.value).toMatchObject({
        items: offset < 2 ? [decoded.graph.nodes[offset === 0 ? 0 : 2]] : [],
        source_truncated: true,
        coverage: { total: 2, exhausted: offset >= 1 },
      });
    }
    const empty = projectAnalysisView(source, {
      kind: "interface-builder",
      collection: "edges",
      document: second,
      offset: 0,
      limit: 1,
    });
    if (!empty.ok) throw empty.error;
    expect(empty.value).toMatchObject({
      items: [],
      source_truncated: true,
      coverage: { total: 0, exhausted: true },
    });
  });
});

describe("Interface Builder analysis views", () => {
  it("keeps resource-root provenance in both summary and detail views without a subject", () => {
    const source: AnalysisViewParent = {
      ...parent(resourceReport()),
      subject: UNKNOWN_EVIDENCE_SUBJECT,
    };
    const summary = projectAnalysisView(source, { kind: "summary" });
    const detail = projectAnalysisView(source, {
      kind: "interface-builder",
      collection: "documents",
      offset: 0,
      limit: 64,
    });
    if (!summary.ok) throw summary.error;
    if (!detail.ok) throw detail.error;

    expect(analysisViewResultSchema.parse(summary.value)).toMatchObject({
      artifact: { path: resourceRoot.canonical_path, sha256: null },
      resource_root: resourceRoot,
      summary: { target_sha256: null },
    });
    expect(analysisViewResultSchema.parse(detail.value)).toMatchObject({
      artifact: { path: resourceRoot.canonical_path, sha256: null },
      resource_root: resourceRoot,
      items: report().documents,
    });
  });

  it("summarizes documents and graph counts without rows", () => {
    const projected = projectAnalysisView(parent(), { kind: "summary" });
    if (!projected.ok) throw projected.error;
    expect(projected.value).toMatchObject({
      kind: "summary",
      parent_operation: "decode_interface_builder",
      artifact: { sha256: target },
      summary: {
        documents: report().documents,
        available_counts: { nodes: 3, edges: 1, coverage: 1 },
        node_kinds: { control: 1, scene: 2 },
        edge_relations: { contains: 1 },
        coverage_statuses: { complete: 1 },
        truncated: false,
      },
      coverage: { examined: 7, total: 7 },
    });
    expect(JSON.stringify(projected.value)).not.toContain("main:button");
  });

  it("pages one document's nodes and keeps decoder truncation visible", () => {
    const projected = projectAnalysisView(parent(), {
      kind: "interface-builder",
      collection: "nodes",
      document: main,
      offset: 1,
      limit: 5,
    });
    if (!projected.ok) throw projected.error;
    expect(projected.value).toMatchObject({
      kind: "interface-builder",
      items: [node("main:button", "control", main)],
      source_truncated: false,
      coverage: { status: "page", examined: 1, total: 2, exhausted: true },
    });
    const truncated = projectAnalysisView(parent(report(true)), {
      kind: "interface-builder",
      collection: "coverage",
      offset: 0,
      limit: 64,
    });
    if (!truncated.ok) throw truncated.error;
    expect(truncated.value).toMatchObject({
      items: report().graph.coverage,
      source_truncated: true,
      unknowns: expect.arrayContaining([
        expect.stringContaining("The decoded graph is incomplete"),
      ]),
    });
  });

  it("refuses unknown documents, other views and mismatched targets", () => {
    const unknown = projectAnalysisView(parent(), {
      kind: "interface-builder",
      collection: "edges",
      document: "Contents/Resources/Missing.nib",
      offset: 0,
      limit: 64,
    });
    if (unknown.ok) throw new Error("expected an unknown-document refusal");
    expect(unknown.error).toMatchObject({
      issues: [{ path: ["view", "document"] }],
    });
    const wrongKind = projectAnalysisView(parent(), {
      kind: "macho",
      facet: "imports",
      offset: 0,
      limit: 64,
    });
    if (wrongKind.ok) throw new Error("expected a view-kind refusal");
    expect(wrongKind.error).toMatchObject({ issues: [{ path: ["view"] }] });
    const mismatched = projectAnalysisView(parent(report(), "d".repeat(64)), {
      kind: "summary",
    });
    if (mismatched.ok) throw new Error("expected a subject refusal");
    expect(mismatched.error).toMatchObject({
      issues: [{ path: ["source", "subject"] }],
    });
  });
});

it.each([false, true])(
  "continues filtered node pages when the first matching row is oversized: %s",
  (oversized) => {
    const decoded = report();
    const nodes = Array.from({ length: 40 }, (_, index) => ({
      ...node(`main:${index}`, "control", main),
      name: `${index}-${"x".repeat(oversized ? (index === 0 ? ANALYSIS_VIEW_PAGE_BYTES : 1) : 32 * 1024)}`,
    }));
    decoded.graph.nodes = [node("other", "control", second), ...nodes];
    const source = parent(decoded);
    const read = (offset: number) => {
      const page = projectAnalysisView(source, {
        kind: "interface-builder",
        collection: "nodes",
        document: main,
        offset,
        limit: nodes.length,
      });
      if (!page.ok) throw page.error;
      if (page.value.kind !== "interface-builder")
        throw new Error("Expected an Interface Builder page");
      expect(page.value).toMatchObject({
        source_truncated: decoded.graph.truncated,
      });
      expect(page.value).not.toHaveProperty("byte_limited");
      if (oversized && offset === 0) {
        expect(page.value.items).toEqual([nodes[0]]);
        expect(Buffer.byteLength(JSON.stringify(page.value))).toBeGreaterThan(
          ANALYSIS_VIEW_PAGE_BYTES,
        );
      } else
        expect(
          Buffer.byteLength(JSON.stringify(page.value)),
        ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
      return page.value;
    };
    const first = read(0);
    const next = first.coverage.next_offset;
    expect(next).toBe(first.items.length);
    expect(first.coverage.total).toBe(nodes.length);
    if (next === null) throw new Error("Expected a continuation offset");
    const last = read(next);
    expect([...first.items, ...last.items]).toEqual(nodes);
    expect(last.coverage).toMatchObject({
      total: nodes.length,
      next_offset: null,
    });
  },
);
