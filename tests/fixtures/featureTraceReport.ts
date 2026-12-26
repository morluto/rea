import { JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE } from "../../src/contracts/javascript/javascriptRuntimeReconciliationExample.js";
import { digestCanonicalValue } from "../../src/domain/canonicalDigest.js";
import { javascriptApplicationAnalysisResultSchema } from "../../src/domain/javascript/javascriptApplicationAnalysis.js";
import {
  createJavaScriptApplicationEdge,
  createJavaScriptApplicationGraph,
  createJavaScriptApplicationNode,
} from "../../src/domain/javascript/javascriptApplicationGraph.js";
import { applicationFeatureTraceResultSchema } from "../../src/domain/javascript/javascriptFeatureTraceSchemas.js";

export const buildFeatureTraceReport = (
  payloads: readonly string[],
  options: {
    readonly includeHandoffs?: boolean;
    readonly sortNodesByDigest?: boolean;
  } = {},
) => {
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
  return applicationFeatureTraceResultSchema.parse({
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
};
