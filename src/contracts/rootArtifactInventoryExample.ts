import type {
  ArtifactNode,
  ArtifactOccurrence,
} from "../domain/artifactGraph.js";
import {
  artifactGraphDigest,
  artifactIdForContent,
  artifactManifestId,
  occurrenceIdForLocation,
} from "../domain/artifactIdentity.js";

/** Common raw inventory for catalog examples with only a root occurrence. */
export const rootArtifactInventoryExample = (
  sha: string,
  format: "file" | "apk" | "ipa" | "directory" | "hap",
) => {
  const artifactId = artifactIdForContent(sha);
  const entryKind = format === "directory" ? "directory" : "file";
  const nodes: ArtifactNode[] = [
    {
      artifact_id: artifactId,
      format: format === "directory" || format === "file" ? format : "zip",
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
        entryKind,
      }),
      artifact_id: artifactId,
      parent_occurrence_id: null,
      ...(format === "file" ? { relationship_coverage: "complete" } : {}),
      logical_path: ".",
      entry_kind: entryKind,
      artifact_kind: "resource",
      artifact_format: format,
      declared_size: 1,
      compressed_size: null,
      executable: false,
      encrypted: false,
      hash_status: "verified",
      source_location: null,
      limitations: [],
    },
  ];
  const graphSha256 = artifactGraphDigest({
    nodes,
    occurrences,
    edges: [],
    contradictions: [],
  });
  return {
    manifest: {
      manifest_id: artifactManifestId(artifactId, graphSha256),
      root_artifact_id: artifactId,
      root_sha256: sha,
      root_format: format,
      graph_sha256: graphSha256,
      node_count: nodes.length,
      occurrence_count: occurrences.length,
      edge_count: 0,
    },
    nodes,
    occurrences,
    edges: [],
    provenance: [],
    integrity_contradictions: [],
    coverage: { scope: "root", status: "complete" },
    limitations: [],
  };
};
