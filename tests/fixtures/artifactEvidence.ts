import { sha256 } from "../support/sha256.js";
import {
  artifactInventoryResultSchema,
  type ArtifactInventoryResult,
} from "../../src/domain/artifactGraph.js";
import {
  artifactGraphDigest,
  artifactManifestId,
} from "../../src/domain/artifactIdentity.js";
import {
  createEvidence,
  evidenceSubjectInput,
  type Evidence,
  type EvidenceSubjectTarget,
} from "../../src/domain/evidence.js";

/** Recreate an inventory summary fixture with altered result or parameters. */
export const recreateArtifactSummary = (
  target: EvidenceSubjectTarget,
  summary: Evidence,
  normalizedResult: Evidence["normalized_result"],
  parameters: Evidence["parameters"] = summary.parameters,
): Evidence =>
  createEvidence(target, summary.provider, {
    predicateType: summary.predicate_type,
    operation: summary.operation,
    parameters,
    result: normalizedResult,
    ...(summary.analysis_profile === null
      ? {}
      : { analysisProfile: summary.analysis_profile }),
    rawResult: summary.raw_result,
    confidence: summary.confidence,
    authority: summary.authority,
    environment: summary.environment,
    limitations: summary.limitations,
    ...(summary.relationship_coverage === null
      ? {}
      : { relationshipCoverage: summary.relationship_coverage }),
    locations: summary.locations,
    evidenceLinks: summary.evidence_links,
  });

/** Require an explicitly observed occurrence in a real inventory. */
export const artifactOccurrenceAt = (
  inventory: ArtifactInventoryResult,
  path: string,
) => {
  const occurrence = inventory.occurrences.find(
    (item) => item.logical_path === path,
  );
  if (occurrence === undefined)
    throw new Error(`Missing inventory path: ${path}`);
  return occurrence;
};

export const occurrenceAt = (evidence: Evidence, path: string) =>
  artifactOccurrenceAt(
    artifactInventoryResultSchema.parse(evidence.normalized_result),
    path,
  );

/** Recommit altered inventory occurrences as a historically recorded observation. */
export const historicalInventoryEvidence = (
  source: Evidence,
  alter: (
    occurrence: ArtifactInventoryResult["occurrences"][number],
  ) => ArtifactInventoryResult["occurrences"][number],
  confidence: "observed" | "derived" = "derived",
): Evidence => {
  const inventory = artifactInventoryResultSchema.parse(
    source.normalized_result,
  );
  const occurrences = inventory.occurrences.map(alter);
  const graphSha256 = artifactGraphDigest({
    nodes: inventory.nodes,
    occurrences,
    edges: inventory.edges,
    contradictions: inventory.integrity_contradictions,
  });
  return createEvidence(evidenceSubjectInput(source.subject), source.provider, {
    operation: "inventory_artifact",
    parameters: {},
    result: {
      ...inventory,
      occurrences,
      manifest: {
        ...inventory.manifest,
        graph_sha256: graphSha256,
        manifest_id: artifactManifestId(
          inventory.manifest.root_artifact_id,
          graphSha256,
        ),
      },
    },
    confidence,
    authority: "shipped-artifact",
  });
};

/** Partition a real scan into authenticated partial observations for merge tests. */
export const fragmentInventoryEvidence = (
  evidence: Evidence,
  count: number,
): readonly Evidence[] => {
  const inventory = artifactInventoryResultSchema.parse(
    evidence.normalized_result,
  );
  const subject = evidence.subject;
  return Array.from({ length: count }, (_, index) =>
    createEvidence(evidenceSubjectInput(subject), evidence.provider, {
      operation: "inventory_artifact",
      parameters: evidence.parameters,
      confidence: "derived",
      authority: evidence.authority,
      result: {
        ...inventory,
        nodes: inventory.nodes.filter(
          (_, ordinal) => ordinal % count === index,
        ),
        occurrences: inventory.occurrences.filter(
          (_, ordinal) => ordinal % count === index,
        ),
        edges: inventory.edges.filter(
          (_, ordinal) => ordinal % count === index,
        ),
      },
    }),
  );
};

/** Metadata for a parser fixture's caller-selected path and exact bytes. */
export const fixtureArtifact = (path: string, bytes: Uint8Array) => ({
  path,
  sha256: sha256(bytes),
  bytes: bytes.length,
});
