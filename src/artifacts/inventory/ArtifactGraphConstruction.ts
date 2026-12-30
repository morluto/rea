import { isTruncatedInesSelection } from "../../domain/inesContainer.js";
import { groupByNonNullKey } from "../../domain/appendToMapList.js";
import { artifactFormatDescriptor } from "../artifactFormats.js";
import {
  hasWasmV1Header,
  isStandaloneArtifactFormat,
  recognizeBoundedArtifactFormat,
} from "../../domain/artifactFormatRecognition.js";
import {
  ARTIFACT_LEADING_BYTES,
  type ArtifactDocumentFormat,
} from "../../domain/artifactDocument.js";
import type { ArtifactClassificationEvidence } from "../ArtifactClassificationProbe.js";
import {
  hasDestinationPath,
  asarHeaderAdmissionFailure,
} from "../../resources/index.js";
import { mayHaveSourceMapPrefix } from "../../domain/sourceMapPrefix.js";
import { compareUnicodeCodePoints } from "../../domain/unicodeCodePointOrder.js";
import { isJavaScriptSourcePath } from "../../domain/javascript/javascriptArtifactFiles.js";
import { JVM_CLASS_IDENTITY_LIMIT_REASON } from "../../domain/java/jvmClassFile.js";
import { digestCanonicalValue } from "../../domain/canonicalDigest.js";
import type { DirectoryRootDigest } from "../../domain/directoryTreeDigest.js";
import { hasBinaryPlistSignature } from "../../domain/apple/appleArchiveFormat.js";
import {
  artifactEdgeId,
  artifactIdForNode,
  occurrenceIdForLocation,
} from "../../domain/artifactIdentity.js";
import type {
  ArtifactEntry,
  ArtifactReader,
  ArtifactReaderTraversal,
} from "../../resources/index.js";
import type {
  ArtifactCommand,
  ArtifactEdge,
  ArtifactNode,
  ArtifactOccurrence,
} from "../../domain/artifactGraph.js";
import {
  zipPackageFormatForPath,
  type ZipPackageFormat,
} from "../../domain/zipPackageFormat.js";
import { hasDosMzMagic, parseMzHeaderEvidence } from "../../domain/dosMz.js";
import { classifyFatContainerEvidence } from "../../domain/apple/machoContainer.js";
import {
  parsePeRecordFacts,
  parsePeRecordStructure,
  readNativeHeaderFormat,
} from "../../domain/binaryTarget.js";

export const createOccurrence = (
  entry: ArtifactEntry,
  path: string,
  parent: string | null,
  options: {
    readonly duplicateOrdinal?: number;
    readonly pathBeforeNormalization?: string;
    readonly sourceFormat?: ArtifactReader["format"];
  } = {},
): ArtifactOccurrence => {
  const duplicateOrdinal = options.duplicateOrdinal ?? 0;
  const role =
    entry.kind === "metadata"
      ? { kind: "package-metadata" as const, format: "unknown" as const }
      : entry.kind === "directory"
        ? {
            kind: path.toLowerCase().endsWith(".framework")
              ? ("framework" as const)
              : ("container" as const),
            format: "directory" as const,
          }
        : containerSuffixFamily(path) === undefined
          ? classifyArtifactPath(path)
          : ({ kind: "unknown", format: "unknown" } as const);
  return {
    occurrence_id: `scan:${entry.kind}:${String(duplicateOrdinal)}:${path}`,
    artifact_id: null,
    parent_occurrence_id: parent,
    logical_path: path,
    ...(entry.sourcePath !== undefined ||
    (options.pathBeforeNormalization ?? entry.path) !== path
      ? { source_path: entry.sourcePath ?? entry.path }
      : {}),
    entry_kind: entry.kind,
    artifact_kind: role.kind,
    artifact_format: role.format,
    declared_size: entry.declaredSize,
    compressed_size: entry.compressedSize,
    executable: entry.executable,
    encrypted: entry.encrypted,
    ...(entry.unpacked ||
    (options.sourceFormat === "asar" && entry.kind === "file")
      ? { unpacked: entry.unpacked }
      : {}),
    hash_status: entry.encrypted ? "unavailable" : "not-hashed",
    source_location:
      entry.encrypted ||
      entry.byteOffset === null ||
      entry.declaredSize === null
        ? null
        : {
            offset: entry.byteOffset,
            length: entry.byteLength ?? entry.declaredSize,
          },
    limitations: [...entry.limitations],
    ...(entry.declaredIntegrity === null
      ? {}
      : { declared_integrity: { ...entry.declaredIntegrity } }),
    ...(entry.formatMetadata === undefined
      ? {}
      : { format_metadata: { ...entry.formatMetadata } }),
    ...(entry.linkTarget === undefined
      ? {}
      : { link_target: { ...entry.linkTarget } }),
  };
};

export const noteUnreadContainerSuffix = (
  occurrence: ArtifactOccurrence,
): void => {
  if (occurrence.entry_kind === "directory") return;
  const family = containerSuffixFamily(occurrence.logical_path);
  if (family === undefined) return;
  occurrence.limitations.push(
    `The path suffix suggests ${family.toUpperCase()}, but these bytes were not read, so the container family is unknown.`,
  );
};

const containerSuffixFamily = (
  path: string,
): "asar" | ZipPackageFormat | undefined => {
  const lower = path.toLowerCase();
  return lower.endsWith(".asar") ? "asar" : zipPackageFormatForPath(lower);
};

export const materializeDirectoryNodes = (
  occurrences: ArtifactOccurrence[],
  nodes: Map<string, ArtifactNode>,
): void => {
  const directories: { directory: ArtifactOccurrence; depth: number }[] = [];
  const childrenByParent = new Map<string, ArtifactOccurrence[]>();
  for (const directory of occurrences) {
    if (
      directory.entry_kind !== "directory" ||
      directory.hash_status === "unavailable"
    )
      continue;
    directories.push({
      directory,
      depth: directory.logical_path.split("/").length,
    });
    childrenByParent.set(directory.occurrence_id, []);
  }
  if (directories.length === 0) return;

  for (const occurrence of occurrences) {
    if (occurrence.parent_occurrence_id !== null)
      childrenByParent.get(occurrence.parent_occurrence_id)?.push(occurrence);
  }
  directories.sort((left, right) => right.depth - left.depth);
  for (const { directory } of directories) {
    const children = childrenByParent
      .get(directory.occurrence_id)!
      .map(({ logical_path, artifact_id, entry_kind }) => ({
        name: logical_path.slice(directory.logical_path.length + 1),
        artifact_id,
        entry_kind,
      }))
      .sort((left, right) => compareUnicodeCodePoints(left.name, right.name));
    const node = createArtifactNode({
      sha256: digestCanonicalValue({ kind: "directory", children }, "Artifact"),
      size: 0,
      format: "directory",
      architecture: null,
      contentState: "virtual",
    });
    nodes.set(node.artifact_id, node);
    directory.artifact_id = node.artifact_id;
    directory.hash_status = "verified";
  }
};

export const createRootNode = (input: {
  readonly digest:
    | ({
        readonly sha256: string;
        readonly bytes: number;
      } & ArtifactClassificationEvidence)
    | null;
  readonly occurrences: readonly ArtifactOccurrence[];
  readonly treeDigest?: DirectoryRootDigest | undefined;
  readonly observedFormat?: "jvm-class" | ArtifactDocumentFormat | undefined;
}): ArtifactNode =>
  createArtifactNode({
    sha256:
      input.digest?.sha256 ??
      (input.treeDigest?.status === "complete"
        ? input.treeDigest.sha256
        : undefined) ??
      digestCanonicalValue(
        {
          kind: "directory-root",
          children: input.occurrences
            .map(({ logical_path, artifact_id }) => ({
              logical_path,
              artifact_id,
            }))
            .sort((left, right) =>
              compareUnicodeCodePoints(left.logical_path, right.logical_path),
            ),
        },
        "Artifact",
      ),
    size: input.digest?.bytes ?? 0,
    ...(input.digest === null
      ? { format: "directory" as const, architecture: null }
      : input.observedFormat === undefined
        ? classifyArtifactHeader(input.digest, input.digest.bytes)
        : { format: input.observedFormat, architecture: null }),
    contentState: "materialized",
  });

export const createArtifactNode = (input: {
  readonly sha256: string;
  readonly size: number;
  readonly format: ArtifactNode["format"];
  readonly architecture: ArtifactNode["architecture"];
  readonly contentState: ArtifactNode["content_state"];
}): ArtifactNode => ({
  artifact_id: artifactIdForNode({
    sha256: input.sha256,
    content_state: input.contentState,
  }),
  format: input.format,
  sha256: input.sha256,
  size: input.size,
  media_type: null,
  architecture: input.architecture,
  content_state: input.contentState,
  limitations: [],
});

export const rootOccurrenceFor = (
  node: ArtifactNode,
  metadata: {
    readonly prefix: Buffer | undefined;
    readonly size: number;
    readonly executable: boolean;
    readonly format: ArtifactOccurrence["artifact_format"];
    readonly path: string;
    readonly formatMetadata?: ArtifactOccurrence["format_metadata"];
  },
): ArtifactOccurrence => ({
  occurrence_id: occurrenceIdForLocation({
    rootArtifactId: node.artifact_id,
    logicalPath: ".",
    entryKind: metadata.format === "directory" ? "directory" : "file",
  }),
  artifact_id: node.artifact_id,
  parent_occurrence_id: null,
  logical_path: ".",
  entry_kind: metadata.format === "directory" ? "directory" : "file",
  artifact_kind:
    artifactFormatDescriptor(metadata.format)?.occurrenceContainer === true
      ? "container"
      : artifactRoleForFormat(metadata.path, metadata.format).kind,
  artifact_format: metadata.format,
  declared_size: metadata.size,
  compressed_size: null,
  executable: metadata.executable,
  encrypted:
    (metadata.formatMetadata?.kind === "godot-pck" ||
      metadata.formatMetadata?.kind === "unityfs" ||
      metadata.formatMetadata?.kind === "wxapkg") &&
    metadata.formatMetadata.directory_status === "encrypted",
  hash_status: "verified",
  source_location: null,
  ...(metadata.formatMetadata !== undefined
    ? { format_metadata: metadata.formatMetadata }
    : (metadata.format === "maven-pom" || metadata.format === "openapi-json") &&
        metadata.prefix !== undefined
      ? {
          format_metadata: {
            kind: "document-header" as const,
            leading_bytes: metadata.prefix
              .subarray(0, ARTIFACT_LEADING_BYTES)
              .toString("hex"),
          },
        }
      : {}),
  limitations: [],
});

export const rekeyOccurrences = (
  rootArtifactId: string,
  occurrences: ArtifactOccurrence[],
): void => {
  const parentReplacements = new Map<string, string | undefined>();
  for (const occurrence of occurrences)
    if (occurrence.parent_occurrence_id !== null)
      parentReplacements.set(occurrence.parent_occurrence_id, undefined);

  const ordinalByPath = new Map<string, number>();
  for (const occurrence of occurrences) {
    const ordinal = ordinalByPath.get(occurrence.logical_path) ?? 0;
    ordinalByPath.set(occurrence.logical_path, ordinal + 1);
    const finalId = occurrenceIdForLocation({
      rootArtifactId,
      logicalPath: occurrence.logical_path,
      entryKind: occurrence.entry_kind,
      ...(ordinal === 0 ? {} : { duplicateOrdinal: ordinal }),
    });
    if (parentReplacements.has(occurrence.occurrence_id))
      parentReplacements.set(occurrence.occurrence_id, finalId);
    occurrence.occurrence_id = finalId;
  }
  if (parentReplacements.size === 0) return;
  for (const occurrence of occurrences)
    if (occurrence.parent_occurrence_id !== null)
      occurrence.parent_occurrence_id =
        parentReplacements.get(occurrence.parent_occurrence_id) ??
        occurrence.parent_occurrence_id;
};

export const indexNonRootParentArtifacts = (
  occurrences: readonly ArtifactOccurrence[],
  rootOccurrenceId?: string,
): ReadonlyMap<string, string | null> => {
  const artifacts = new Map<string, string | null>();
  for (const { parent_occurrence_id } of occurrences)
    if (
      parent_occurrence_id !== null &&
      parent_occurrence_id !== rootOccurrenceId
    )
      artifacts.set(parent_occurrence_id, null);
  if (artifacts.size === 0) return artifacts;
  for (const { occurrence_id, artifact_id } of occurrences)
    if (artifacts.has(occurrence_id)) artifacts.set(occurrence_id, artifact_id);
  return artifacts;
};

const sourceMapTargetPath = (
  occurrence: ArtifactOccurrence,
): string | undefined =>
  occurrence.artifact_kind === "source-map" && occurrence.logical_path !== "."
    ? occurrence.logical_path.slice(0, -".map".length)
    : undefined;

export const indexSourceMapTargets = (
  occurrences: readonly ArtifactOccurrence[],
): ReadonlyMap<string, readonly ArtifactOccurrence[]> => {
  const targets = new Map<string, ArtifactOccurrence[]>();
  for (const occurrence of occurrences) {
    const path = sourceMapTargetPath(occurrence);
    if (path !== undefined && !targets.has(path)) targets.set(path, []);
  }
  for (const occurrence of occurrences)
    if (hasDestinationPath(occurrence.entry_kind))
      targets.get(occurrence.logical_path)?.push(occurrence);
  return targets;
};

export const createArtifactEdges = (
  rootArtifactId: string,
  occurrences: ArtifactOccurrence[],
  parentArtifacts: ReadonlyMap<string, string | null>,
  traversalStatus: ArtifactReaderTraversal["status"],
  producer?: ArtifactCommand,
): { readonly edges: ArtifactEdge[]; readonly limitations: string[] } => {
  let byPath: ReturnType<typeof indexSourceMapTargets> | undefined;
  const edges: ArtifactEdge[] = [];
  const limitations: string[] = [];
  for (const occurrence of occurrences) {
    let relationshipComplete =
      occurrence.logical_path === "." ||
      (occurrence.parent_occurrence_id !== null &&
        occurrence.artifact_id !== null);
    const sourcePath = sourceMapTargetPath(occurrence);
    const sourceCandidates =
      sourcePath === undefined
        ? undefined
        : (byPath ??= indexSourceMapTargets(occurrences)).get(sourcePath);
    const mappedSource =
      sourceCandidates?.length === 1 &&
      sourceCandidates[0]?.entry_kind === "file" &&
      sourceCandidates[0].artifact_id !== null
        ? sourceCandidates[0]
        : undefined;
    if (sourcePath !== undefined) {
      const unknownMapping =
        (sourceCandidates?.length ?? 0) > 1
          ? {
              occurrence: `Source-map target is unknown because multiple occurrences share ${JSON.stringify(sourcePath)}.`,
              coverage: `Source-map relationships are unknown because multiple occurrences share ${JSON.stringify(sourcePath)}.`,
            }
          : sourceCandidates?.length === 1 &&
              sourceCandidates[0]?.entry_kind === "file" &&
              mappedSource === undefined
            ? {
                occurrence: `Source-map target identity is unknown because the matching occurrence at ${JSON.stringify(sourcePath)} has no content identity.`,
                coverage: `Source-map relationships are unknown because the matching occurrence at ${JSON.stringify(sourcePath)} has no content identity.`,
              }
            : undefined;
      if (unknownMapping !== undefined) {
        relationshipComplete = false;
        occurrence.limitations.push(unknownMapping.occurrence);
        limitations.push(unknownMapping.coverage);
      }
      if (traversalStatus === "unknown") relationshipComplete = false;
    }
    occurrence.relationship_coverage = relationshipComplete
      ? "complete"
      : "unknown";
    if (
      occurrence.parent_occurrence_id === null ||
      occurrence.artifact_id === null
    )
      continue;
    const parentArtifactId =
      mappedSource?.artifact_id ??
      parentArtifacts.get(occurrence.parent_occurrence_id) ??
      rootArtifactId;
    const semantic = {
      parent_artifact_id: parentArtifactId,
      relation:
        occurrence.entry_kind === "slice"
          ? ("slice-of" as const)
          : occurrence.format_metadata?.kind === "pyinstaller-entry" &&
              occurrence.format_metadata.bytecode_header === "derived"
            ? ("derived-from" as const)
            : occurrence.artifact_kind === "source-map"
              ? mappedSource === undefined
                ? ("contains" as const)
                : ("maps-source" as const)
              : relationFor(occurrence.logical_path),
      occurrence_id: occurrence.occurrence_id,
    };
    edges.push({
      edge_id: artifactEdgeId(semantic, occurrence),
      ...semantic,
      producer: occurrence.entry_kind === "slice" ? (producer ?? null) : null,
      ordinal: edges.length,
    });
  }
  return { edges, limitations };
};

interface ArtifactParentIndex {
  readonly children: Map<string, ArtifactParentIndex>;
  occurrences?: readonly ArtifactOccurrence[];
}

export interface ArtifactParentResolution {
  readonly limitations: readonly string[];
  readonly unknownParentOccurrences: ReadonlySet<ArtifactOccurrence>;
}

export const resolveOccurrenceParents = (
  occurrences: readonly ArtifactOccurrence[],
  expandedContainerIds: ReadonlySet<string>,
): ArtifactParentResolution => {
  const parentsByPath = groupByNonNullKey(occurrences, (occurrence) =>
    hasDestinationPath(occurrence.entry_kind) &&
    (occurrence.entry_kind === "directory" ||
      expandedContainerIds.has(occurrence.occurrence_id))
      ? occurrence.logical_path
      : null,
  );
  const root: ArtifactParentIndex = { children: new Map() };
  for (const [path, parents] of parentsByPath) {
    if (parents.length > 1)
      for (const parent of parents)
        if (parent.entry_kind === "directory") {
          parent.artifact_id = null;
          parent.hash_status = "unavailable";
          parent.limitations.push(
            "This directory occurrence cannot be materialized because multiple directory entries share its logical path.",
          );
        }
    let branch = root;
    for (const segment of path.split("/")) {
      let child = branch.children.get(segment);
      if (child === undefined) {
        child = { children: new Map() };
        branch.children.set(segment, child);
      }
      branch = child;
    }
    branch.occurrences = parents;
  }
  const limitations = new Set<string>();
  const unknownParentOccurrences = new Set<ArtifactOccurrence>();
  for (const occurrence of occurrences) {
    if (occurrence.entry_kind === "metadata") continue;
    const path = occurrence.logical_path;
    let branch = root;
    let parent: ArtifactOccurrence | undefined;
    let ambiguousParentPath: string | undefined;
    let prefix = "";
    for (let start = 0; ;) {
      const slash = path.indexOf("/", start);
      if (slash < 0) break;
      const segment = path.slice(start, slash);
      const child = branch.children.get(segment);
      if (child === undefined) break;
      branch = child;
      prefix = prefix.length === 0 ? segment : `${prefix}/${segment}`;
      const candidates = branch.occurrences;
      if (candidates?.length === 1) {
        parent = candidates[0];
        ambiguousParentPath = undefined;
      } else if (candidates !== undefined && candidates.length > 1) {
        parent = undefined;
        ambiguousParentPath = prefix;
      }
      start = slash + 1;
    }
    occurrence.parent_occurrence_id = parent?.occurrence_id ?? null;
    if (ambiguousParentPath !== undefined) {
      const limitation = `The parent occurrence for ${JSON.stringify(path)} is unknown because multiple observed directory or container occurrences share ${JSON.stringify(ambiguousParentPath)}.`;
      occurrence.limitations.push(limitation);
      limitations.add(limitation);
      unknownParentOccurrences.add(occurrence);
    }
  }
  return {
    limitations: [...limitations].sort(compareUnicodeCodePoints),
    unknownParentOccurrences,
  };
};

export const classifyArtifactPath = (
  path: string,
): {
  readonly kind: ArtifactOccurrence["artifact_kind"];
  readonly format: ArtifactOccurrence["artifact_format"];
} => {
  const lower = path.toLowerCase();
  if (lower.endsWith(".map"))
    return { kind: "source-map", format: "source-map" };
  if (isJavaScriptSourcePath(path))
    return { kind: "javascript", format: "javascript-bundle" };
  if (/\.framework(?:\/|$)/u.test(lower))
    return { kind: "framework", format: "file" };
  if (/\.(?:node|dylib|so)$/u.test(lower))
    return {
      kind: lower.endsWith(".node") ? "native-addon" : "dynamic-library",
      format: "file",
    };
  if (lower.endsWith(".plist")) return { kind: "plist", format: "plist" };
  if (lower.endsWith(".entitlements"))
    return { kind: "entitlements", format: "entitlements" };
  return { kind: "resource", format: "file" };
};

export const classifyArtifactContent = (
  path: string,
  evidence: ArtifactClassificationEvidence,
  fileSize: number,
): {
  readonly kind: ArtifactOccurrence["artifact_kind"];
  readonly format: ArtifactOccurrence["artifact_format"];
  readonly contentFormat: ArtifactNode["format"];
  readonly contentArchitecture: ArtifactNode["architecture"];
  readonly malformedPe?: true | undefined;
  readonly identityLimitation?: string;
} => {
  const { prefix, asarHeader } = evidence;
  const {
    format: contentFormat,
    architecture: contentArchitecture,
    ...observations
  } = classifyArtifactHeader(evidence, fileSize);
  const byPath = classifyArtifactPath(path);
  let role: ReturnType<typeof classifyArtifactPath>;
  if (
    contentFormat === "plist" &&
    !hasBinaryPlistSignature(prefix) &&
    (["javascript", "source-map", "entitlements"].includes(byPath.kind) ||
      path.toLowerCase().endsWith(".asar"))
  )
    role = byPath;
  else if (
    contentFormat === "file" &&
    path.toLowerCase().endsWith(".asar") &&
    asarHeader.state !== "rejected"
  ) {
    if (asarHeader.state === "limit")
      throw asarHeaderAdmissionFailure(
        asarHeader.admission,
        asarHeader.extents?.headerBytes,
      );
    role = { kind: "container", format: "asar" };
  } else if (
    contentFormat === "file" &&
    isTruncatedInesSelection(path, prefix, fileSize)
  )
    role = { kind: "container", format: "ines" };
  else if (
    contentFormat === "file" &&
    byPath.kind === "source-map" &&
    mayHaveSourceMapPrefix(prefix)
  )
    role = byPath;
  else role = artifactRoleForFormat(path, contentFormat, byPath);
  return { ...role, contentFormat, contentArchitecture, ...observations };
};

const artifactRoleForFormat = (
  path: string,
  format: ArtifactOccurrence["artifact_format"],
  byPath = classifyArtifactPath(path),
): ReturnType<typeof classifyArtifactPath> => {
  if (format === "file" && byPath.kind === "source-map")
    return { kind: "resource", format };
  if (format === "file" || format === byPath.format) return byPath;
  if (format === "unknown") return { kind: "unknown", format };
  if (format === "zip")
    return {
      kind: "container",
      format: zipPackageFormatForPath(path) ?? format,
    };
  if (format === "uefi" || isStandaloneArtifactFormat(format))
    return { kind: "resource", format };
  if (format === "plist") return { kind: "plist", format };
  const descriptor = artifactFormatDescriptor(format);
  if (descriptor?.roleContainer === true) return { kind: "container", format };
  if (descriptor?.role !== undefined) return { kind: descriptor.role, format };
  return {
    kind: ["native-addon", "dynamic-library"].includes(byPath.kind)
      ? byPath.kind
      : ("executable" as const),
    format,
  };
};

export const classifyArtifactHeader = (
  evidence: ArtifactClassificationEvidence,
  fileSize: number,
): Pick<ArtifactNode, "format" | "architecture"> & {
  readonly malformedPe?: true | undefined;
  readonly identityLimitation?: string;
} => {
  const {
    prefix,
    suffix,
    iso9660Descriptor,
    mzWindowsHeaderSignature,
    mzWindowsHeaderRecord,
  } = evidence;
  const only = (format: ArtifactNode["format"]) => ({
    format,
    architecture: null,
  });
  if (fileSize === 0 && prefix.length === 0 && suffix?.length === 0)
    return only("file");
  // A refused or incomplete claim stays a file instead of another container.
  // The scan holds a bounded prefix, the trailer and the ISO 9660 descriptor
  // signature, so it cannot locate an ESP flash partition table, and a flash
  // dump is classified by its first image.
  const recognized = recognizeBoundedArtifactFormat({
    prefix,
    fileSize,
    suffix,
    iso9660Descriptor,
    xmlPlistSignature: evidence.xmlPlistSignature,
    documentFormat: evidence.documentFormat,
    kubernetesAuditEvent: evidence.kubernetesAuditEvent,
  });
  if (recognized !== undefined) return only(recognized);
  const fatFormat = classifyFatArtifact(evidence);
  if (
    evidence.jvmClassScanLimited &&
    (fatFormat === null || fatFormat === "unknown")
  )
    return {
      ...only("unknown"),
      identityLimitation: `${JVM_CLASS_IDENTITY_LIMIT_REASON}. Extract this entry by occurrence ID to inspect its bytes separately.`,
    };
  if (fatFormat !== null) return only(fatFormat);
  const native = readNativeHeaderFormat(prefix, fileSize);
  if (!native.ok) return only("unknown");
  if (native.value !== null) return native.value;
  if (hasDosMzMagic(prefix)) {
    if (
      !Number.isSafeInteger(fileSize) ||
      fileSize < prefix.length ||
      prefix.length < Math.min(fileSize, 64)
    )
      return only("unknown");
    const mzEvidence = parseMzHeaderEvidence(
      prefix,
      fileSize,
      mzWindowsHeaderSignature,
    );
    const { windowsHeader } = mzEvidence;
    if (windowsHeader.state === "signature-needed") return only("unknown");
    if (windowsHeader.state === "candidate") return only("unknown");
    if (windowsHeader.state === "declared") {
      const windowsOffset = windowsHeader.offset;
      if (windowsHeader.signature === "PE" && windowsOffset >= 64) {
        const inline =
          windowsOffset < prefix.length
            ? prefix.subarray(windowsOffset)
            : undefined;
        const observed =
          mzWindowsHeaderRecord?.offset === windowsOffset
            ? mzWindowsHeaderRecord.bytes
            : undefined;
        const record =
          (observed?.length ?? 0) > (inline?.length ?? 0) ? observed : inline;
        const structure =
          record === undefined ? undefined : parsePeRecordStructure(record);
        if (structure?.ok) {
          const facts = parsePeRecordFacts(structure.value, undefined);
          return {
            format: "pe",
            architecture: facts.ok ? facts.value.metadata.architecture : null,
          };
        }
        return { format: "unknown", architecture: null, malformedPe: true };
      }
      if (windowsHeader.signature === "PE")
        return { format: "unknown", architecture: null, malformedPe: true };
      return only("unknown");
    }
    if (mzEvidence.dos.ok) return only("dos-mz");
    return only("unknown");
  }
  if (
    prefix.length >= 6 &&
    prefix[0] === 0x37 &&
    prefix[1] === 0x7a &&
    prefix[2] === 0xbc &&
    prefix[3] === 0xaf &&
    prefix[4] === 0x27 &&
    prefix[5] === 0x1c
  )
    return only("7z");
  if (
    prefix.length >= 3 &&
    prefix[0] === 0x42 &&
    prefix[1] === 0x5a &&
    prefix[2] === 0x68
  )
    return only("bzip2");
  if (
    prefix.length >= 6 &&
    prefix[0] === 0xfd &&
    prefix[1] === 0x37 &&
    prefix[2] === 0x7a &&
    prefix[3] === 0x58 &&
    prefix[4] === 0x5a &&
    prefix[5] === 0x00
  )
    return only("xz");
  if (hasWasmV1Header(prefix)) return only("wasm");
  if (
    prefix.length >= 8 &&
    prefix[0] === 0x64 &&
    prefix[1] === 0x65 &&
    prefix[2] === 0x78 &&
    prefix[3] === 0x0a &&
    prefix[4]! >= 0x30 &&
    prefix[4]! <= 0x39 &&
    prefix[5]! >= 0x30 &&
    prefix[5]! <= 0x39 &&
    prefix[6]! >= 0x30 &&
    prefix[6]! <= 0x39 &&
    prefix[7] === 0x00
  )
    return only("dex");
  return only("file");
};

const classifyFatArtifact = (
  evidence: ArtifactClassificationEvidence,
): ArtifactNode["format"] | null => {
  const { prefix, fatHeader, fatSliceHeadersByOffset } = evidence;
  if (
    fatHeader.state === "needs-data" ||
    fatHeader.state === "malformed" ||
    fatHeader.state === "truncated"
  )
    return "unknown";
  if (fatHeader.state === "not-fat") return fatHeader.jvmClass?.kind ?? null;
  const identity = classifyFatContainerEvidence(
    fatHeader,
    prefix,
    fatSliceHeadersByOffset,
  );
  return identity.state === "mach-o" ? "mach-o-universal" : "unknown";
};

const relationFor = (path: string): ArtifactEdge["relation"] =>
  path.toLowerCase().includes(".framework/") ? "embeds" : "contains";
