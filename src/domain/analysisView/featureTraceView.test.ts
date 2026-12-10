import { expect, it } from "vitest";
import { JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE } from "../../contracts/javascript/javascriptRuntimeReconciliationExample.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import { javascriptApplicationAnalysisResultSchema } from "../javascript/javascriptApplicationAnalysis.js";
import {
  createJavaScriptApplicationEdge,
  createJavaScriptApplicationGraph,
  createJavaScriptApplicationNode,
} from "../javascript/javascriptApplicationGraph.js";
import { applicationFeatureTraceResultSchema } from "../javascript/javascriptFeatureTraceSchemas.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

const buildTraceParent = (
  payloads: readonly string[],
  options: {
    readonly includeHandoffs?: boolean;
    readonly sortNodesByDigest?: boolean;
  } = {},
): AnalysisViewParent => {
  const appEv = JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE;
  const appAnalysis = javascriptApplicationAnalysisResultSchema.parse(
    appEv.normalized_result,
  );
  const templateObs = appAnalysis.graph.nodes[0]!.observations[0]!;
  const digests = Array.from({ length: payloads.length }, (_, index) => {
    const sha256 = String((index % 9) + 1).repeat(63) + String(index % 10);
    const probe = createJavaScriptApplicationNode({
      kind: "javascript-asset",
      identity: {
        strategy: "content-digest",
        stability: "global-exact",
        sha256,
      },
      observations: [
        {
          label: "probe",
          properties: {},
          evidence: templateObs.evidence,
        },
      ],
    });
    return { sha256, node_id: probe.node_id };
  });
  if (options.sortNodesByDigest)
    digests.sort((left, right) =>
      left.node_id < right.node_id ? -1 : left.node_id > right.node_id ? 1 : 0,
    );
  const nodes = payloads.map((payload, index) => {
    const sha256 = digests[index]!.sha256;
    const path = `src/node-${String(index)}.js`;
    return createJavaScriptApplicationNode({
      kind: "javascript-asset",
      identity: {
        strategy: "content-digest",
        stability: "global-exact",
        sha256,
      },
      observations: [
        {
          label: path,
          properties: { path, payload },
          evidence: {
            ...templateObs.evidence,
            artifact: { available: true, artifact_id: `art_${sha256}`, sha256 },
            location: {
              available: true,
              value: { kind: "artifact-path", path },
            },
          },
        },
      ],
    });
  });
  const edges = payloads.map((payload, index) =>
    createJavaScriptApplicationEdge({
      relation: index % 2 === 0 ? "calls" : "imports",
      source_node_id: nodes[(index + 1) % nodes.length]!.node_id,
      target_node_id: nodes[index]!.node_id,
      properties: {},
      evidence: {
        ...templateObs.evidence,
        location: {
          available: true,
          value: {
            kind: "artifact-path",
            path: `src/node-${String(index)}.js`,
          },
        },
        limitations: [payload],
      },
    }),
  );
  const graph = createJavaScriptApplicationGraph({
    schema: "JavaScriptApplicationGraph",
    root_node_ids: [nodes[0]!.node_id],
    nodes,
    edges,
    coverage: appAnalysis.graph.coverage,
    limitations: [],
  });
  const handoffs = options.includeHandoffs
    ? payloads.map((payload, index) => ({
        native_node_id: nodes[index]!.node_id,
        artifact_sha256: String((index % 9) + 1).repeat(64),
        artifact_path: `native/${String(index)}.node`,
        export_node_ids: [nodes[index]!.node_id],
        requested_exports: [payload],
        status: "requires-provider-analysis" as const,
        providers: [],
        evidence_ids: [],
        recommended_tools: ["open_binary" as const],
      }))
    : [];
  const report = applicationFeatureTraceResultSchema.parse({
    trace_id: `jatr_${digestCanonicalValue({ graph_id: graph.graph_id })}`,
    source_evidence_id: appEv.evidence_id,
    source_graph_id: graph.graph_id,
    seed: {
      kind: "module",
      value: "src/node-0.js",
      match: "exact",
      case_sensitive: false,
    },
    direction: "both",
    seed_matches: nodes.map((node) => ({
      node_id: node.node_id,
      kind: node.kind,
      basis: "identity" as const,
      field: "path",
    })),
    graph,
    paths: payloads.map((payload, index) => ({
      path_id: `jatp_${digestCanonicalValue({ index, id: nodes[index]!.node_id })}`,
      start_node_id: nodes[(index + 1) % nodes.length]!.node_id,
      end_node_id: nodes[index]!.node_id,
      end_kind: nodes[index]!.kind,
      node_ids: [
        nodes[(index + 1) % nodes.length]!.node_id,
        nodes[index]!.node_id,
      ],
      edge_ids: [edges[index]!.edge_id],
      authorities: [payload],
      contains_inference: false,
    })),
    native_handoffs: handoffs,
    summary: {
      matched_seeds: nodes.length,
      traced_nodes: nodes.length,
      traced_edges: edges.length,
      terminal_paths: payloads.length,
      native_handoffs: handoffs.length,
      observed_facts: nodes.length,
      inferred_facts: 0,
      unknown_facts: 0,
      unavailable_facts: 0,
    },
    coverage: {
      status: "complete-within-source",
      source_graph_status: graph.coverage.status,
      total_seed_matches: nodes.length,
    },
    evidence_links: [appEv.evidence_id],
    limitations: [],
  });
  return {
    predicateType: "rea.analysis",
    evidenceId: `ev_${"a".repeat(64)}`,
    operation: "trace_application_feature",
    normalizedResult: report,
    subject: appEv.subject,
    limitations: [],
  };
};

const collectTracePages = (
  parent: AnalysisViewParent,
  collection: "paths" | "nodes" | "edges" | "seed_matches" | "native_handoffs",
  expectedTotal: number,
  extra: Record<string, unknown> = {},
  enforceByteBudget = true,
) => {
  const items: unknown[] = [];
  const offsets: Array<number | null> = [];
  const pageSizes: number[] = [];
  const pageBytes: number[] = [];
  let next: number | null = 0;
  while (next !== null) {
    const projected = projectAnalysisView(parent, {
      kind: "feature-trace",
      collection,
      ...extra,
      offset: next,
      limit: 64,
    } as never);
    if (!projected.ok) throw projected.error;
    const result = projected.value;
    if (result.kind !== "feature-trace")
      throw new Error("Expected feature-trace page");
    expect(result.view_digest).toMatch(/^[a-f0-9]{64}$/u);
    const bytes = Buffer.byteLength(JSON.stringify(result));
    if (enforceByteBudget)
      expect(bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
    expect(result.coverage.total).toBe(expectedTotal);
    expect(result.items.length).toBeGreaterThan(0);
    items.push(...result.items);
    pageSizes.push(result.items.length);
    pageBytes.push(bytes);
    next = result.coverage.next_offset;
    offsets.push(next);
    expect(offsets.length).toBeLessThanOrEqual(expectedTotal);
  }
  return { items, offsets, pageSizes, pageBytes };
};

it("splits nodes, paths, filtered edges, and native_handoffs pages under ANALYSIS_VIEW_PAGE_BYTES", () => {
  const payloads = Array.from(
    { length: 16 },
    (_, index) => `p_${String(index)}_${"a".repeat(150_000)}`,
  );
  const parent = buildTraceParent(payloads, { includeHandoffs: true });

  const nodes = collectTracePages(parent, "nodes", 16, {
    where: {},
    include_observations: true,
  });
  expect(nodes.offsets.length).toBeGreaterThan(1);
  expect(nodes.items).toHaveLength(16);

  const paths = collectTracePages(parent, "paths", 16, { where: {} });
  expect(paths.offsets.length).toBeGreaterThan(1);
  expect(paths.items).toHaveLength(16);

  const filteredEdges = collectTracePages(parent, "edges", 8, {
    where: { relations: ["calls"] },
  });
  expect(filteredEdges.offsets.length).toBeGreaterThan(1);
  expect(filteredEdges.items).toHaveLength(8);

  const handoffs = collectTracePages(parent, "native_handoffs", 16);
  expect(handoffs.offsets.length).toBeGreaterThan(1);
  expect(handoffs.items).toHaveLength(16);
});

it("returns an oversized trace node or path alone and continues across [1, 2, null]", () => {
  const parent = buildTraceParent(["head", "z".repeat(1_200_000), "tail"], {
    sortNodesByDigest: true,
  });
  const nodes = collectTracePages(
    parent,
    "nodes",
    3,
    { where: {}, include_observations: true },
    false,
  );
  expect(nodes.offsets).toEqual([1, 2, null]);
  expect(nodes.items).toHaveLength(3);
  expect(nodes.pageSizes[1]).toBe(1);
  expect(nodes.pageBytes[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
  expect(nodes.pageBytes[0]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(nodes.pageBytes[2]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);

  const paths = collectTracePages(parent, "paths", 3, { where: {} }, false);
  expect(paths.offsets).toEqual([1, 2, null]);
  expect(paths.items).toHaveLength(3);
  expect(paths.pageSizes[1]).toBe(1);
  expect(paths.pageBytes[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
  expect(paths.pageBytes[0]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(paths.pageBytes[2]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
});

it("keeps empty filters and past-end pages empty and exhausted", () => {
  const parent = buildTraceParent(["first", "second"]);
  const emptyFilter = projectAnalysisView(parent, {
    kind: "feature-trace",
    collection: "nodes",
    where: { kinds: [] },
    include_observations: false,
    offset: 0,
    limit: 64,
  });
  if (!emptyFilter.ok) throw emptyFilter.error;
  expect(emptyFilter.value).toMatchObject({
    kind: "feature-trace",
    items: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 0,
      next_offset: null,
      exhausted: true,
    },
  });
  const pastEnd = projectAnalysisView(parent, {
    kind: "feature-trace",
    collection: "seed_matches",
    offset: 10,
    limit: 64,
  });
  if (!pastEnd.ok) throw pastEnd.error;
  expect(pastEnd.value).toMatchObject({
    kind: "feature-trace",
    items: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 2,
      next_offset: null,
      exhausted: true,
    },
  });
});
