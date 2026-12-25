import { addToMapSet } from "../addToMapSet.js";
import { appendToMapList } from "../appendToMapList.js";
import { uniqueSorted } from "../canonicalOrdering.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import { absenceClaimable } from "../comparisonSemantics.js";
import { joinCoverageStatus } from "../coverage.js";
import { digestCanonicalValue } from "../canonicalDigest.js";

import { applicationCoverageKnowledge } from "./javascriptApplicationEvidenceSchemas.js";
import type { ApplicationGraphComparisonSource } from "./javascriptApplicationGraph.js";
import type { HistoricalSourceGraph } from "../referenceSourceGraph.js";
import {
  SOURCE_TO_BUNDLE_SIGNAL_WEIGHTS,
  sourceToBundleComparisonResultSchema,
  type SourceToBundleCandidate,
  type SourceToBundleComparisonItem,
  type SourceToBundleComparisonResult,
} from "./sourceToBundleComparisonSchemas.js";
import {
  buildSourceToBundleCandidateIndex,
  candidateHasDigest,
  candidateIdsForSource,
  historicalSourceFiles,
  scoreSourceToBundleCandidate,
  sourceBearingNodes,
  sourceToBundleCandidateIdentity,
  type SourceToBundleCandidateIndex,
} from "./sourceToBundleSignals.js";

interface SourceToBundleComparisonInput {
  readonly reference: HistoricalSourceGraph;
  readonly application: ApplicationGraphComparisonSource;
}

interface ClassifiedMapping {
  readonly status: SourceToBundleComparisonItem["status"];
  readonly confidence: SourceToBundleComparisonItem["confidence"];
  readonly currentNodeIds: string[];
  readonly limitation: string;
}

interface ComparisonProjection {
  readonly sources: ReturnType<typeof historicalSourceFiles>;
  readonly currentNodes: ReturnType<typeof sourceBearingNodes>;
  readonly index: SourceToBundleCandidateIndex;
  readonly absenceComplete: boolean;
}

interface MappingProjection {
  readonly items: SourceToBundleComparisonItem[];
  readonly candidateEvaluations: number;
}

export const compareSourceToBundle = (
  input: SourceToBundleComparisonInput,
): SourceToBundleComparisonResult => {
  const steps = compareSourceToBundleSteps(input);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export function* compareSourceToBundleSteps(
  input: SourceToBundleComparisonInput,
): Generator<void, SourceToBundleComparisonResult> {
  const projection = projectComparison(input);
  const mappings = yield* compareMappingSteps(input, projection);
  const mappedCurrentIds = new Set<string>();
  for (const { current_node_ids: nodeIds, candidates } of mappings.items) {
    for (const id of nodeIds) mappedCurrentIds.add(id);
    const selected = new Set(nodeIds);
    for (const candidate of candidates) {
      if (
        candidate.representation_node_ids === undefined ||
        !selected.has(candidate.current_node_id)
      )
        continue;
      for (const id of candidate.representation_node_ids)
        mappedCurrentIds.add(id);
    }
  }
  const unmappedCurrentNodeIds = projection.currentNodes
    .map(({ node_id: nodeId }) => nodeId)
    .filter((nodeId) => !mappedCurrentIds.has(nodeId));
  const semanticResult = {
    reference: {
      root_sha256: input.reference.root_sha256,
      inventory_state: input.reference.inventory_state,
    },
    application: {
      evidence_id: input.application.evidenceId,
      graph_id: input.application.graph.graph_id,
      root_artifact_sha256: input.application.rootArtifactSha256,
    },
    scoring: scoringModel(),
    summary: comparisonSummary(mappings.items),
    items: mappings.items,
    unmapped_current_node_ids: unmappedCurrentNodeIds,
    coverage: comparisonCoverage(projection, mappings, input),
    evidence_links: [input.application.evidenceId],
    limitations: comparisonLimitations(input),
  };
  return sourceToBundleComparisonResultSchema.parse({
    ...semanticResult,
    comparison_id: `stbc_${digestCanonicalValue(semanticResult, "Source-to-bundle comparison")}`,
  });
}

const projectComparison = (
  input: SourceToBundleComparisonInput,
): ComparisonProjection => {
  const sources = historicalSourceFiles(input.reference);
  const currentNodes = sourceBearingNodes(input.application.graph.nodes);
  const index = buildSourceToBundleCandidateIndex(currentNodes);
  return {
    sources,
    currentNodes,
    index,
    absenceComplete:
      input.reference.inventory_state === "complete" &&
      absenceClaimable(input.application.graph.coverage),
  };
};

function* compareMappingSteps(
  input: SourceToBundleComparisonInput,
  projection: ComparisonProjection,
): Generator<void, MappingProjection> {
  const belongsToLongerPath = longerPathOwnership(
    input.reference.entries,
    projection.index,
  );
  let candidateEvaluations = 0;
  const provisionalItems: SourceToBundleComparisonItem[] = [];
  for (const source of projection.sources) {
    const candidateIds = candidateIdsForSource(source, projection.index);
    candidateEvaluations += candidateIds.length;
    const scored: SourceToBundleCandidate[] = [];
    for (const nodeId of candidateIds) {
      const candidate = scoreSourceToBundleCandidate(
        source,
        nodeId,
        projection.index,
      );
      if (candidate !== null) scored.push(candidate);
      yield;
    }
    scored.sort(compareCandidates);
    const classification = classifyMapping(
      scored,
      projection.absenceComplete,
      (candidate) =>
        source.sha256 !== null &&
        candidateHasDigest(projection.index, candidate),
      (candidate) => belongsToLongerPath(candidate, source.path),
    );
    const semantic = {
      source_path: source.path,
      source_sha256: source.sha256,
      source_language: source.language,
      status: classification.status,
      confidence: classification.confidence,
      current_node_ids: classification.currentNodeIds,
      candidates: scored,
      limitations: uniqueSorted([
        ...source.limitations,
        classification.limitation,
      ]),
    };
    provisionalItems.push({
      mapping_id: mappingId(input, semantic),
      ...semantic,
    });
    yield;
  }
  return {
    items: markMergedMappings(input, provisionalItems),
    candidateEvaluations,
  };
}

const comparisonCoverage = (
  projection: ComparisonProjection,
  mappings: MappingProjection,
  input: SourceToBundleComparisonInput,
): SourceToBundleComparisonResult["coverage"] => ({
  status: coverageStatus(input),
  reference_inventory_state: input.reference.inventory_state,
  application_graph_status: input.application.graph.coverage.status,
  retained_source_files: projection.sources.length,
  retained_application_nodes: projection.currentNodes.length,
  candidate_evaluations: mappings.candidateEvaluations,
});

const scoringModel = (): SourceToBundleComparisonResult["scoring"] => ({
  algorithm: "rea-source-to-bundle-signals",
  minimum_candidate_score: 20,
  weights: SOURCE_TO_BUNDLE_SIGNAL_WEIGHTS.map(([signal, weight]) => ({
    signal,
    weight,
  })),
});

const classifyMapping = (
  candidates: readonly SourceToBundleCandidate[],
  absenceComplete: boolean,
  digestComparable: (candidate: SourceToBundleCandidate) => boolean,
  belongsToLongerPath: (candidate: SourceToBundleCandidate) => boolean,
): ClassifiedMapping => {
  const exact = candidates.filter((candidate) =>
    hasSignal(candidate, "exact-source-digest"),
  );
  if (exact.length === 1)
    return {
      status: "unchanged",
      confidence: "exact",
      currentNodeIds: [exact[0]?.current_node_id ?? ""].filter(Boolean),
      limitation:
        "Exact byte identity does not establish equivalent load context or runtime behavior.",
    };
  if (exact.length > 1)
    return {
      status: "duplicated",
      confidence: "exact",
      currentNodeIds: uniqueSorted(
        exact.map(({ current_node_id: nodeId }) => nodeId),
      ),
      limitation:
        "The same historical source digest occurs in multiple current source occurrences.",
    };
  const locatedCandidates = candidates.filter(
    (candidate) => locationValues(candidate).length > 0,
  );
  const pathCandidates = locatedCandidates.filter(
    (candidate) => !belongsToLongerPath(candidate),
  );
  const topScore = pathCandidates[0]?.score;
  const topPathCandidates =
    topScore === undefined
      ? []
      : pathCandidates.filter(({ score }) => score === topScore);
  if (topPathCandidates.length === 1) {
    const candidate = topPathCandidates[0];
    if (candidate !== undefined && digestComparable(candidate))
      return {
        status: "modified",
        confidence: candidate.confidence === "high" ? "high" : "medium",
        currentNodeIds: [candidate.current_node_id],
        limitation:
          "Location evidence links the source to the current node, but their source digests differ.",
      };
    return {
      status: "unknown",
      confidence: "unknown",
      currentNodeIds:
        candidate === undefined ? [] : [candidate.current_node_id],
      limitation:
        "Location evidence links the source to the current node, but comparable source digests are unavailable.",
    };
  }
  if (topPathCandidates.length > 1)
    return {
      status: "split",
      confidence: "medium",
      currentNodeIds: uniqueSorted(
        topPathCandidates.map(({ current_node_id: nodeId }) => nodeId),
      ),
      limitation:
        "Multiple equally scored current source occurrences retain the historical source path; this is a static split inference, not runtime proof.",
    };
  if (locatedCandidates.length > 0)
    return {
      status: "unknown",
      confidence: "unknown",
      currentNodeIds: [],
      limitation:
        "Every current location that ends with this source path holds the exact digest of a longer historical path, so no mapping was forced.",
    };
  if (candidates.length > 0)
    return {
      status: "unknown",
      confidence: "unknown",
      currentNodeIds: [],
      limitation: candidates.some((candidate) =>
        hasSignal(candidate, "unicode-equivalent-path"),
      )
        ? "Unicode-equivalent paths are inferred candidates only; filesystem paths with distinct Unicode spellings may identify different files, so no mapping was forced."
        : "Only weak basename or extension signals were available; no mapping was forced.",
    };
  return absenceComplete
    ? {
        status: "removed",
        confidence: "high",
        currentNodeIds: [],
        limitation:
          "No retained current node matched exact digest or path signals within complete static inventories.",
      }
    : {
        status: "unknown",
        confidence: "unknown",
        currentNodeIds: [],
        limitation:
          "No candidate was observed, but incomplete input or graph coverage prevents a removal claim.",
      };
};

const LOCATION_SIGNALS: ReadonlySet<
  SourceToBundleCandidate["signals"][number]["kind"]
> = new Set([
  "source-map-original-path",
  "current-path-exact",
  "current-path-suffix",
]);

const locationValues = (candidate: SourceToBundleCandidate): string[] =>
  candidate.signals.flatMap(({ kind, current_values: values }) =>
    LOCATION_SIGNALS.has(kind) ? values : [],
  );

const longerPathOwnership = (
  entries: HistoricalSourceGraph["entries"],
  index: SourceToBundleCandidateIndex,
): ((candidate: SourceToBundleCandidate, sourcePath: string) => boolean) => {
  const suffixesByDigest = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (entry.kind !== "file" || entry.sha256 === null) continue;
    const { path, sha256 } = entry;
    for (
      let slash = path.indexOf("/");
      slash !== -1;
      slash = path.indexOf("/", slash + 1)
    )
      addToMapSet(suffixesByDigest, sha256, path.slice(slash + 1));
  }
  const owns = (digest: string, sourcePath: string): boolean =>
    suffixesByDigest.get(digest)?.has(sourcePath) === true;
  return (candidate, sourcePath) => {
    if (locationValues(candidate).includes(sourcePath)) return false;
    const current = index.nodes.get(sourceToBundleCandidateIdentity(candidate));
    if (current === undefined) return false;
    const { identity } = current.node;
    return (
      (current.digests.size > 0 &&
        [...current.digests].every((digest) => owns(digest, sourcePath))) ||
      (identity.strategy === "artifact-local-key" &&
        current.occurrence === undefined &&
        owns(identity.artifact_sha256, sourcePath))
    );
  };
};

const markMergedMappings = (
  input: SourceToBundleComparisonInput,
  items: readonly SourceToBundleComparisonItem[],
): SourceToBundleComparisonItem[] => {
  const sourcesByNode = new Map<string, string[]>();
  for (const item of items) {
    if (item.status !== "unchanged" || item.current_node_ids.length !== 1)
      continue;
    const nodeId = item.current_node_ids[0];
    const candidate = item.candidates.find(
      (candidate) => candidate.current_node_id === nodeId,
    );
    if (candidate === undefined) continue;
    const key = sourceToBundleCandidateIdentity(candidate);
    appendToMapList(sourcesByNode, key, item.source_path);
  }
  const mergedSources = new Set(
    [...sourcesByNode.values()].filter((group) => group.length > 1).flat(),
  );
  return items.map((item) => {
    if (!mergedSources.has(item.source_path)) return item;
    const { mapping_id: previousMappingId, ...base } = item;
    void previousMappingId;
    const semantic = {
      ...base,
      status: "merged" as const,
      confidence: "exact" as const,
      limitations: uniqueSorted([
        ...item.limitations,
        "Multiple historical source paths have exact digest identity with the same current source occurrence.",
      ]),
    };
    return { ...semantic, mapping_id: mappingId(input, semantic) };
  });
};

const mappingId = (
  input: SourceToBundleComparisonInput,
  item: Omit<SourceToBundleComparisonItem, "mapping_id">,
): string =>
  `stbc_item_${digestCanonicalValue(
    {
      reference_root_sha256: input.reference.root_sha256,
      application_graph_id: input.application.graph.graph_id,
      ...item,
    },
    "Source-to-bundle comparison",
  )}`;

const comparisonSummary = (
  items: readonly SourceToBundleComparisonItem[],
): SourceToBundleComparisonResult["summary"] => {
  const summary = {
    unchanged: 0,
    modified: 0,
    removed: 0,
    split: 0,
    merged: 0,
    duplicated: 0,
    unknown: 0,
  };
  for (const { status } of items) summary[status] += 1;
  return summary;
};

const coverageStatus = (
  input: SourceToBundleComparisonInput,
): SourceToBundleComparisonResult["coverage"]["status"] => {
  const graph = applicationCoverageKnowledge(
    input.application.graph.coverage.status,
  );
  const status = joinCoverageStatus([input.reference.inventory_state, graph]);
  return status === "complete" ? "complete-within-inputs" : status;
};

const comparisonLimitations = (
  input: SourceToBundleComparisonInput,
): string[] =>
  uniqueSorted([
    "Static digest and location signals do not establish runtime behavior, semantic equivalence, or absence of dynamically generated modules.",
    ...input.reference.limitations,
    ...input.application.graph.limitations,
    ...(input.reference.inventory_state === "complete"
      ? []
      : [
          `Historical source inventory is ${input.reference.inventory_state}; unmatched files remain unknown.`,
        ]),
    ...(input.application.graph.coverage.status === "complete"
      ? []
      : [
          `Application graph coverage is ${input.application.graph.coverage.status}; unmatched files remain unknown.`,
        ]),
  ]);

const hasSignal = (
  candidate: SourceToBundleCandidate,
  kind: SourceToBundleCandidate["signals"][number]["kind"],
): boolean => candidate.signals.some((signal) => signal.kind === kind);

const compareCandidates = (
  left: SourceToBundleCandidate,
  right: SourceToBundleCandidate,
): number =>
  right.score - left.score ||
  compareUnicodeCodePoints(
    sourceToBundleCandidateIdentity(left),
    sourceToBundleCandidateIdentity(right),
  );
