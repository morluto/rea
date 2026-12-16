import {
  artifactIntegrityPairOf,
  type ArtifactIntegrityPair,
} from "./artifactIntegrity.js";
import { posix } from "node:path";

import { sha256Hex } from "../kernel/sha256Hex.js";
import { digestCanonicalValue } from "./canonicalDigest.js";
import type {
  ArtifactEdge,
  ArtifactNode,
  ArtifactOccurrence,
  IntegrityContradiction,
} from "./artifactGraph.js";

export const logicalPathNfc = (value: string): string => value.normalize("NFC");

export const normalizeJoinedLogicalPath = (value: string): string => {
  if (value.includes("\0")) return value;
  return logicalPathNfc(posix.normalize(value).replace(/^\.\//u, ""));
};

export const logicalPathEscapesRoot = (path: string): boolean =>
  path.includes("\0") ||
  path === ".." ||
  path.startsWith("../") ||
  path.startsWith("/");

export const artifactIdForContent = (sha256: string): string =>
  `art_${digestCanonicalValue({ sha256 }, "Artifact")}`;

export const artifactIdForNode = (
  node: Pick<ArtifactNode, "sha256" | "content_state">,
): string =>
  node.content_state === "virtual"
    ? `art_${digestCanonicalValue({ sha256: node.sha256, content_state: "virtual" }, "Artifact")}`
    : artifactIdForContent(node.sha256);

export const occurrenceIdForLocation = (input: {
  readonly rootArtifactId: string;
  readonly logicalPath: string;
  readonly entryKind: ArtifactOccurrence["entry_kind"];
  readonly duplicateOrdinal?: number;
}): string => {
  const facts =
    input.logicalPath === "."
      ? { root: input.rootArtifactId }
      : {
          duplicate_ordinal: input.duplicateOrdinal,
          entry_kind: input.entryKind,
          logical_path: input.logicalPath,
          root_artifact_id: input.rootArtifactId,
        };
  const ordinal = facts.duplicate_ordinal;
  if (ordinal !== undefined && !Number.isFinite(ordinal))
    return `occ_${digestCanonicalValue(facts, "Artifact")}`;
  return `occ_${sha256Hex(JSON.stringify(facts))}`;
};

export const artifactGraphDigest = (input: {
  readonly nodes: readonly ArtifactNode[];
  readonly occurrences: readonly ArtifactOccurrence[];
  readonly edges: readonly ArtifactEdge[];
  readonly contradictions: readonly IntegrityContradiction[];
}): string =>
  digestCanonicalValue(
    {
      nodes: input.nodes,
      occurrences: input.occurrences,
      edges: input.edges,
      integrity_contradictions: input.contradictions,
    },
    "Artifact",
  );

export const artifactManifestId = (
  rootArtifactId: string,
  graphSha256: string,
): string =>
  `agm_${digestCanonicalValue(
    { root_artifact_id: rootArtifactId, graph_sha256: graphSha256 },
    "Artifact",
  )}`;

export const artifactContradictionId = (input: {
  readonly rootArtifactId: string;
  readonly logicalPath: string;
  readonly integrity: ArtifactIntegrityPair;
}): string =>
  `ic_${digestCanonicalValue(
    {
      root_artifact_id: input.rootArtifactId,
      logical_path: input.logicalPath,
      ...artifactIntegrityPairOf(input.integrity),
    },
    "Artifact",
  )}`;

export const artifactEdgeId = (
  edge: Pick<ArtifactEdge, "parent_artifact_id" | "relation" | "occurrence_id">,
  occurrence: Pick<ArtifactOccurrence, "artifact_id" | "logical_path">,
): string =>
  `edge_${sha256Hex(
    JSON.stringify({
      child_artifact_id: occurrence.artifact_id,
      logical_path: occurrence.logical_path,
      occurrence_id: edge.occurrence_id,
      parent_artifact_id: edge.parent_artifact_id,
      relation: edge.relation,
    }),
  )}`;
