import { digestCanonicalValue } from "../canonicalDigest.js";
import { uniqueSorted } from "../canonicalOrdering.js";
import type { Evidence } from "../evidence.js";
import { joinCoverageStatus } from "../coverage.js";
import { applicationCoverageKnowledge } from "./javascriptApplicationEvidenceSchemas.js";
import { buildJavaScriptApplicationChangeGraph } from "./javascriptApplicationChangeGraph.js";
import {
  ownedApplicationVersionComparisonResultSchema,
  type ApplicationVersionComparisonResult,
} from "./javascriptApplicationVersionComparisonSchemas.js";
import type { ApplicationGraphComparisonSource } from "./javascriptApplicationGraph.js";
import { classifyJavaScriptApplicationVersions } from "./javascriptApplicationVersionItems.js";
import { matchJavaScriptApplicationVersions } from "./javascriptApplicationVersionKeys.js";

/** Pure inputs after application-layer Evidence authentication. */
export interface ApplicationVersionComparisonProjectionInput {
  readonly left: ApplicationGraphComparisonSource;
  readonly right: ApplicationGraphComparisonSource;
  readonly leftNativeEvidence: readonly Evidence[];
  readonly rightNativeEvidence: readonly Evidence[];
}

/** Compare application entities with ordered unique-only identity tiers. */
export const compareJavaScriptApplicationVersions = (
  input: ApplicationVersionComparisonProjectionInput,
): ApplicationVersionComparisonResult => {
  const matching = matchJavaScriptApplicationVersions(
    input.left.graph.nodes,
    input.right.graph.nodes,
  );
  const projection = classifyJavaScriptApplicationVersions(matching, {
    leftGraph: input.left.graph,
    rightGraph: input.right.graph,
    leftEvidenceId: input.left.evidenceId,
    rightEvidenceId: input.right.evidenceId,
    leftNativeEvidence: input.leftNativeEvidence,
    rightNativeEvidence: input.rightNativeEvidence,
  });
  const changeGraph = buildJavaScriptApplicationChangeGraph({
    left: input.left.graph,
    right: input.right.graph,
    leftEvidenceId: input.left.evidenceId,
    rightEvidenceId: input.right.evidenceId,
    items: projection.items,
  });
  const evidenceLinks = uniqueSorted(
    projection.items.flatMap(({ evidence_links: links }) => links),
  );
  const coverage = comparisonCoverage(input);
  const semantic = {
    left: {
      evidence_id: input.left.evidenceId,
      graph_id: input.left.graph.graph_id,
      root_artifact_sha256: input.left.rootArtifactSha256,
    },
    right: {
      evidence_id: input.right.evidenceId,
      graph_id: input.right.graph.graph_id,
      root_artifact_sha256: input.right.rootArtifactSha256,
    },
    ...comparisonCounts(projection.items),
    items: projection.items,
    graph: changeGraph.graph,
    coverage,
    evidence_links: evidenceLinks,
    limitations: comparisonLimitations(coverage.status),
  };
  return ownedApplicationVersionComparisonResultSchema.parse({
    ...semantic,
    comparison_id: `javc_${digestCanonicalValue(semantic, "Application version comparison")}`,
  });
};

type ComparisonItem = ApplicationVersionComparisonResult["items"][number];

const MATCH_COUNT_FIELD = {
  "exact-node-identity": "exact_node_identity",
  "exact-content-digest": "exact_content_digest",
  "exact-module-source-digest": "exact_module_source_digest",
  "source-map-identity": "source_map_identity",
  "structural-fingerprint": "structural_fingerprint",
  "semantic-key": "semantic_key",
} as const satisfies Record<
  Extract<ComparisonItem["match"], { status: "matched" }>["basis"],
  Exclude<
    keyof ApplicationVersionComparisonResult["matching"],
    "ambiguous" | "unmatched"
  >
>;

const comparisonCounts = (
  items: readonly ComparisonItem[],
): Pick<ApplicationVersionComparisonResult, "summary" | "matching"> => {
  const summary = {
    unchanged: 0,
    added: 0,
    removed: 0,
    changed: 0,
    unknown: 0,
  };
  const matching = {
    exact_node_identity: 0,
    exact_content_digest: 0,
    exact_module_source_digest: 0,
    source_map_identity: 0,
    structural_fingerprint: 0,
    semantic_key: 0,
    ambiguous: 0,
    unmatched: 0,
  };
  for (const { status, match } of items) {
    summary[status] += 1;
    const field =
      match.status === "matched"
        ? MATCH_COUNT_FIELD[match.basis]
        : match.status;
    matching[field] += 1;
  }
  return { summary, matching };
};

const comparisonCoverage = (
  input: ApplicationVersionComparisonProjectionInput,
): ApplicationVersionComparisonResult["coverage"] => {
  const left = input.left.graph.coverage;
  const right = input.right.graph.coverage;
  const joined = joinCoverageStatus([
    applicationCoverageKnowledge(left.status),
    applicationCoverageKnowledge(right.status),
  ]);
  const sourceGraphsTruncated = left.truncated || right.truncated;
  return {
    left_graph_status: left.status,
    right_graph_status: right.status,
    left_graph_omitted_count: left.omitted_count,
    right_graph_omitted_count: right.omitted_count,
    status:
      joined === "complete"
        ? "complete-within-inputs"
        : joined === "unknown"
          ? "unknown"
          : sourceGraphsTruncated
            ? "truncated"
            : "partial",
  };
};

const comparisonLimitations = (
  status: ApplicationVersionComparisonResult["coverage"]["status"],
): string[] =>
  uniqueSorted([
    "Application comparison never uses bundler module ordinals as persistent identity and performs no fuzzy pairing.",
    "Exact digest equality proves byte identity only; source-map, structural-fingerprint, and semantic-key matches retain inferred confidence.",
    "Minified names and chunk locations are not assumed stable across versions.",
    "The comparison reads retained graphs and Evidence only; it does not execute either application.",
    "Native Evidence is linked only by exact subject digest; provider snapshot reuse remains target/provider/profile exact.",
    ...(status === "complete-within-inputs"
      ? []
      : [
          "At least one source graph is incomplete; unmatched entities on the opposite side remain unknown rather than added or removed.",
        ]),
  ]);
