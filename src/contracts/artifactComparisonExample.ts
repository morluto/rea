import {
  artifactGraphDigest,
  artifactIdForContent,
  artifactManifestId,
  occurrenceIdForLocation,
} from "../domain/artifactIdentity.js";
import type {
  ArtifactEdge,
  ArtifactNode,
  ArtifactOccurrence,
  IntegrityContradiction,
} from "../domain/artifactGraph.js";
import { createEvidence } from "../domain/evidence.js";
import { jsonValueSchema } from "../domain/jsonValue.js";

const provider = {
  id: "rea-artifact",
  name: "REA artifact graph",
  version: "1",
} as const;

const inventoryEvidence = (path: string, digit: string) => {
  const sha = digit.repeat(64);
  const artifactId = artifactIdForContent(sha);
  const nodes: ArtifactNode[] = [
    {
      artifact_id: artifactId,
      format: "file",
      sha256: sha,
      size: 1,
      media_type: null,
      architecture: null,
      content_state: "materialized",
      limitations: [],
    },
  ];
  const occurrences: ArtifactOccurrence[] = [
    {
      occurrence_id: occurrenceIdForLocation({
        rootArtifactId: artifactId,
        logicalPath: ".",
        entryKind: "file",
      }),
      artifact_id: artifactId,
      parent_occurrence_id: null,
      relationship_coverage: "complete",
      logical_path: ".",
      entry_kind: "file",
      artifact_kind: "resource",
      artifact_format: "file",
      declared_size: 1,
      compressed_size: null,
      executable: false,
      encrypted: false,
      hash_status: "verified",
      source_location: null,
      limitations: [],
    },
  ];
  const edges: ArtifactEdge[] = [];
  const integrityContradictions: IntegrityContradiction[] = [];
  const graphSha256 = artifactGraphDigest({
    nodes,
    occurrences,
    edges,
    contradictions: integrityContradictions,
  });
  const result = jsonValueSchema.parse({
    manifest: {
      manifest_id: artifactManifestId(artifactId, graphSha256),
      root_artifact_id: artifactId,
      root_sha256: sha,
      root_format: "file",
      graph_sha256: graphSha256,
      node_count: nodes.length,
      occurrence_count: occurrences.length,
      edge_count: edges.length,
    },
    nodes,
    occurrences,
    edges,
    provenance: [],
    integrity_contradictions: integrityContradictions,
    coverage: { scope: "root", status: "complete" },
    limitations: [],
  });
  return createEvidence({ path, sha256: sha, format: "file" }, provider, {
    operation: "inventory_artifact",
    parameters: {},
    result,
    confidence: "observed",
    authority: "shipped-artifact",
  });
};

/** Canonical complete inputs used to advertise artifact comparison. */
export const ARTIFACT_COMPARISON_EXAMPLE = {
  left: inventoryEvidence("fixture-left", "0"),
  right: inventoryEvidence("fixture-right", "1"),
} as const;
