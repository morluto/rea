import {
  createJavaScriptApplicationGraph,
  mergeJavaScriptApplicationNodes,
  type JavaScriptApplicationGraph,
} from "./javascriptApplicationGraph.js";
import type {
  ApplicationEdge,
  ApplicationNode,
} from "./javascriptApplicationGraphSchemas.js";
import type { ParsedStaticLayer } from "./javascriptRuntimeReconciliationParsing.js";
import {
  workerCoverageLedgers,
  type ParsedRuntimeCapture,
} from "./javascriptRuntimeReconciliationCaptureParsing.js";
import { joinCoverageStatus } from "../coverage.js";
import {
  known,
  knownOrNull,
  sumKnownCounts,
  unknownBecause,
  type Known,
} from "../known.js";
import { applicationCoverageKnowledge } from "./javascriptApplicationEvidenceSchemas.js";
import {
  sortByStringKey,
  uniqueSorted,
  uniqueSortedBy,
} from "../canonicalOrdering.js";
import type { RuntimeProjection } from "./javascriptRuntimeReconciliationRuntime.js";

interface ReconciledGraphInput {
  readonly layers: readonly ParsedStaticLayer[];
  readonly captures: readonly ParsedRuntimeCapture[];
  readonly runtime: RuntimeProjection;
  readonly reconciliationEdges: readonly ApplicationEdge[];
  readonly omittedReconciliationItems: number;
}

interface GraphCoverageFacts {
  readonly omissions: Known<number>;
  readonly inputCoverage: ReturnType<typeof reconciliationInputCoverage>;
  readonly outputTruncated: boolean;
}

export type ReconciliationInputStatus =
  | "complete"
  | "partial"
  | "truncated"
  | "unknown";

export const reconciliationInputCoverage = (
  input: Pick<ReconciledGraphInput, "layers" | "captures">,
): {
  readonly status: ReconciliationInputStatus;
  readonly truncated: boolean;
  readonly captureOmissions: Known<number>;
} => {
  const ledgers = input.captures.flatMap((capture) => [
    capture.inspection.completeness,
    ...(capture.kind === "browser"
      ? workerCoverageLedgers(capture.inspection.workers)
      : []),
  ]);
  const captureTruncated = ledgers.some((ledger) =>
    ledger?.conditions.includes("truncated"),
  );
  const captureOmissions = captureTruncated
    ? unknownBecause("a passive capture is truncated")
    : ledgers.some(
          (ledger) =>
            ledger === undefined ||
            ledger.attach_limited_sections.length > 0 ||
            ledger.unavailable_sections.length > 0,
        )
      ? unknownBecause(
          "a passive capture has missing observations or attach-limited or unavailable sections",
        )
      : known(0);
  const coverage = joinCoverageStatus([
    ledgers.every((ledger) => ledger?.status === "complete_within_window")
      ? "complete"
      : "partial",
    ...input.layers.map(({ graph }) =>
      applicationCoverageKnowledge(graph.coverage.status),
    ),
  ]);
  const truncated =
    input.layers.some(({ graph }) => graph.coverage.truncated) ||
    captureTruncated;
  return {
    status:
      coverage === "unknown" ? "unknown" : truncated ? "truncated" : coverage,
    truncated,
    captureOmissions,
  };
};

export interface ReconciledApplicationGraphProjection {
  readonly graph: JavaScriptApplicationGraph;
  readonly omittedGraphItems: number;
  readonly inputCoverage: GraphCoverageFacts["inputCoverage"];
}

export const buildReconciledApplicationGraph = (
  input: ReconciledGraphInput,
): ReconciledApplicationGraphProjection => {
  const merged = mergeJavaScriptApplicationNodes([
    ...input.layers.flatMap(({ graph }) => graph.nodes),
    ...input.runtime.nodes,
  ]);
  const allEdges = [
    ...input.layers.flatMap(({ graph }) => graph.edges),
    ...input.runtime.edges,
    ...input.reconciliationEdges,
  ];
  const content = projectGraphContent(input, merged, allEdges);
  const facts = graphCoverageFacts(input);
  const graph = createJavaScriptApplicationGraph({
    schema: "JavaScriptApplicationGraph",
    root_node_ids: content.rootNodeIds,
    nodes: content.nodes,
    edges: content.edges,
    coverage: graphCoverage(input, facts, content.nodes.length),
    limitations: uniqueSorted([
      ...input.layers.flatMap(({ graph }) => graph.limitations),
      "Runtime presence is bounded to passive capture windows and does not prove feature execution.",
      "Cross-layer observed_as edges are inferences; digest equality proves byte identity only.",
      "Source-map relationships retain their original static authority and are not promoted into runtime matches.",
      ...(facts.inputCoverage.truncated
        ? [
            "One or more source graphs or passive captures were incomplete or truncated.",
          ]
        : []),
      ...(facts.inputCoverage.status === "unknown"
        ? [
            "One or more source graphs could not establish their coverage, so the reconciled graph's coverage is unknown.",
          ]
        : []),
      ...(facts.outputTruncated
        ? [
            "The reconciled graph omitted entities or classifications during projection.",
          ]
        : []),
    ]),
  });
  return {
    graph,
    omittedGraphItems: 0,
    inputCoverage: facts.inputCoverage,
  };
};

const projectGraphContent = (
  input: ReconciledGraphInput,
  nodes: readonly ApplicationNode[],
  edges: readonly ApplicationEdge[],
): {
  readonly rootNodeIds: string[];
  readonly nodes: ApplicationNode[];
  readonly edges: ApplicationEdge[];
} => {
  const rootNodeIds = preferredRootIds(input);
  const retainedNodes = sortByStringKey([...nodes], "node_id");
  const retainedIds = new Set(retainedNodes.map(({ node_id: id }) => id));
  const retainedEdges = uniqueSortedBy(edges, ({ edge_id }) => edge_id).filter(
    ({ source_node_id: source, target_node_id: target }) =>
      retainedIds.has(source) && retainedIds.has(target),
  );
  return {
    rootNodeIds,
    nodes: retainedNodes,
    edges: retainedEdges,
  };
};

const preferredRootIds = (input: ReconciledGraphInput): string[] => {
  const runtime = [...input.runtime.targetNodeByEvidenceId.values()].map(
    ({ node_id: id }) => id,
  );
  const application = input.layers
    .filter(({ role }) => role === "application")
    .flatMap(({ graph }) => graph.root_node_ids);
  const supplemental = input.layers
    .filter(({ role }) => role !== "application")
    .flatMap(({ graph }) => graph.root_node_ids);
  return [...new Set([...runtime, ...application, ...supplemental])];
};

const graphCoverageFacts = (
  input: ReconciledGraphInput,
): GraphCoverageFacts => {
  const projectionOmissions =
    input.runtime.omittedEntities + input.omittedReconciliationItems;
  const inputCoverage = reconciliationInputCoverage(input);
  const outputTruncated = projectionOmissions > 0;
  const omissions = sumKnownCounts([
    inputCoverage.captureOmissions,
    known(projectionOmissions),
    ...input.layers.map(({ graph }) =>
      graph.coverage.omitted_count === null
        ? unknownBecause("a static graph did not count its omissions")
        : known(graph.coverage.omitted_count),
    ),
  ]);
  return { omissions, inputCoverage, outputTruncated };
};

const graphCoverage = (
  input: ReconciledGraphInput,
  facts: GraphCoverageFacts,
  nodeCount: number,
): JavaScriptApplicationGraph["coverage"] => {
  const {
    inputCoverage: { status: inputStatus },
    outputTruncated,
  } = facts;
  if (inputStatus === "unknown")
    return {
      status: "unknown",
      truncated: false,
      omitted_count: null,
      limits: [],
    };
  if (inputStatus === "complete" && !outputTruncated)
    return {
      status: "complete",
      truncated: false,
      omitted_count: 0,
      limits: [],
    };
  const limits: JavaScriptApplicationGraph["coverage"]["limits"] = [];
  if (inputStatus === "truncated")
    limits.push({
      name: "runtime-reconciliation-input-coverage",
      value: input.layers.length + input.captures.length,
      unit: "items",
    });
  if (outputTruncated)
    limits.push({
      name: "runtime-reconciliation-output-limits",
      value: nodeCount,
      unit: "items",
    });
  return {
    status: "partial",
    truncated: limits.length > 0,
    omitted_count: knownOrNull(facts.omissions, (count) => count),
    limits,
  };
};
