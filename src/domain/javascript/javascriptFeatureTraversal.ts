import type {
  ApplicationEdge,
  ApplicationNode,
} from "./javascriptApplicationGraphSchemas.js";
import type { JavaScriptApplicationGraph } from "./javascriptApplicationGraph.js";
import { sortByStringKey } from "../canonicalOrdering.js";
import {
  buildFeatureAdjacency,
  getFeatureGraphIndex,
} from "./javascriptFeatureGraphIndex.js";

interface Predecessor {
  readonly previousNodeId: string;
  readonly edgeId: string;
}

export interface ApplicationFeatureTraversal {
  readonly nodes: ApplicationNode[];
  readonly edges: ApplicationEdge[];
  readonly predecessors: ReadonlyMap<string, Predecessor>;
}

export const traverseApplicationFeature = (
  graph: JavaScriptApplicationGraph,
  seedNodeIds: readonly string[],
  direction: "outgoing" | "incoming" | "both",
): ApplicationFeatureTraversal => {
  const index = getFeatureGraphIndex(graph);
  const nodeById =
    index?.nodesById ??
    new Map(graph.nodes.map((node) => [node.node_id, node]));
  const adjacency =
    index?.adjacency(direction) ??
    buildFeatureAdjacency(graph.edges, direction);
  const visited = new Set(seedNodeIds);
  const retainedEdges = new Map<string, ApplicationEdge>();
  const predecessors = new Map<string, Predecessor>();
  const ascendedOnly = new Set<string>();
  const queue = [...seedNodeIds];
  for (let offset = 0; offset < queue.length; offset += 1) {
    const current = queue[offset];
    if (current === undefined) continue;
    const confined = ascendedOnly.has(current);
    for (const entry of adjacency.get(current) ?? []) {
      if (confined && !entry.ascends) continue;
      retainedEdges.set(entry.edge.edge_id, entry.edge);
      const next = entry.nextNodeId;
      if (!nodeById.has(next)) continue;
      const nextConfined = confined || entry.ascends;
      if (visited.has(next) && (nextConfined || !ascendedOnly.has(next)))
        continue;
      if (!visited.has(next)) {
        visited.add(next);
        predecessors.set(next, {
          previousNodeId: current,
          edgeId: entry.edge.edge_id,
        });
      }
      if (nextConfined) ascendedOnly.add(next);
      else ascendedOnly.delete(next);
      queue.push(next);
    }
  }
  const nodes: ApplicationNode[] = [];
  for (const nodeId of visited) {
    const node = nodeById.get(nodeId);
    if (node !== undefined) nodes.push(node);
  }
  if (nodes.length > 1) sortByStringKey(nodes, "node_id");
  const edges = [...retainedEdges.values()];
  if (edges.length > 1) sortByStringKey(edges, "edge_id");
  return {
    nodes,
    edges,
    predecessors,
  };
};
