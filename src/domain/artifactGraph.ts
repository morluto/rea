import { completeOrUnknownCoverageSchema } from "./coverage.js";
import {
  artifactCrc32PairSchema,
  artifactDfuCrc32PairSchema,
  artifactIntegrityClaimSchema,
  artifactNuitkaCrc32PairSchema,
  artifactSha256PairSchema,
  artifactMd5PairSchema,
  artifactSha1PairSchema,
  signedAfterPackingExplanationSchema,
} from "./artifactIntegrity.js";
import { artifactFormatMetadataSchema } from "./artifactFormatMetadata.js";
import { z } from "zod";
import { artifactReaderLimitsSchema } from "./artifactReaderLimits.js";
import { prefixedDigestSchema } from "./../domain/digests.js";
import { inesInventorySchema } from "./inesContainer.js";
import {
  ZIP_APPLICATION_PACKAGE_FORMATS,
  ZIP_JVM_ARCHIVE_FORMATS,
} from "./zipPackageFormat.js";
import {
  nuitkaExtractionFactsSchema,
  nuitkaInventorySchema,
} from "./nuitka/nuitkaFacts.js";
import { directoryRootDigestSchema } from "./directoryTreeDigest.js";

export const artifactTraversalOmissionKindSchema = z.enum([
  "fifo",
  "socket",
  "block-device",
  "character-device",
  "unsupported",
  "directory-descendants",
]);
export type ArtifactTraversalOmissionKind = z.infer<
  typeof artifactTraversalOmissionKindSchema
>;

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const artifactIdSchema = prefixedDigestSchema("art");
const occurrenceIdSchema = prefixedDigestSchema("occ");
const edgeIdSchema = prefixedDigestSchema("edge");
const manifestIdSchema = prefixedDigestSchema("agm");
const extractionIdSchema = prefixedDigestSchema("aex");
const contradictionIdSchema = prefixedDigestSchema("ic");
const boundedRelativePathSchema = z
  .string()
  .min(1)
  .refine(
    (path) =>
      !path.startsWith("/") &&
      path.split("/").every((part) => part !== "" && part !== ".."),
    "Expected a normalized relative POSIX path without traversal",
  );

const artifactKindSchema = z.enum([
  "container",
  "executable",
  "dynamic-library",
  "framework",
  "native-addon",
  "javascript",
  "source-map",
  "plist",
  "entitlements",
  "resource",
  "universal-slice",
  "package-metadata",
  "unknown",
]);

export const ARTIFACT_FORMAT_IDS = [
  "dotnet-bundle",
  "dotnet-assembly",
  "bun-standalone",
  "deno-standalone",
  "dmg",
  "zip",
  "pkg",
  "asar",
  "ines",
  "game-boy-rom",
  "gba-rom",
  "nds",
  "renpy-archive",
  "anvil-region",
  "lua-bytecode",
  "mega-drive-rom",
  "n64-rom",
  "psx-exe",
  "godot-pck",
  "qt-rcc",
  "unityfs",
  "wxapkg",
  "jimage",
  "tar",
  "ar",
  "dotnet-resources",
  "dds",
  "glb",
  "ktx",
  "ktx2",
  "ogg-opus",
  "riff-xma2",
  "bink2",
  "vulkan-pipeline-cache",
  "uimage",
  "nso",
  "nro",
  "android-boot-image",
  "android-dtbo",
  "android-ota-payload",
  "android-vbmeta",
  "android-sparse-image",
  "android-super-image",
  "ubi-image",
  "romfs",
  "ext4",
  "erofs",
  "iso9660",
  "uefi",
  "javascript-bundle",
  "source-map",
  "mach-o-universal",
  "mach-o",
  "elf",
  "pe",
  "dos-mz",
  "dos-com",
  "raw-binary",
  "gamecube-dol",
  "hopper",
  "analysis-database",
  ...ZIP_APPLICATION_PACKAGE_FORMATS,
  ...ZIP_JVM_ARCHIVE_FORMATS,
  "plist",
  "entitlements",
  "directory",
  "file",
  "pyinstaller",
  "node-sea",
  "nuitka",
  "intel-hex",
  "srec",
  "esp-image",
  "uf2",
  "dfuse",
  "amiga-hunk",
  "bflt",
  "esp-flash-image",
  "fit",
  "windows-prefetch",
  "swf",
  "mcuboot",
  "qualcomm-mbn",
  "apple-img4",
  "apple-pef",
  "mql-program",
  "esp8266-image",
  "ntfs-mft",
  "systemd-journal",
  "auditd-log",
  "kubernetes-audit-log",
  "evtx",
  "nettrace",
  "windows-minidump",
  "sqlite",
  "windows-shortcut",
  "python-pyc",
  "delphi-map",
  "maven-pom",
  "openapi-json",
  "jvm-class",
  "baml",
  "devicetree",
  "esp-nvs",
  "deb",
  "labview-rsrc",
  "hermes-bytecode",
  "unknown",
] as const;

export type ArtifactFormatId = (typeof ARTIFACT_FORMAT_IDS)[number];

const artifactFormatSchema = z.enum(ARTIFACT_FORMAT_IDS);

const artifactContentFormatSchema = artifactFormatSchema.extract([
  "ines",
  "game-boy-rom",
  "gba-rom",
  "nds",
  "renpy-archive",
  "anvil-region",
  "lua-bytecode",
  "mega-drive-rom",
  "n64-rom",
  "psx-exe",
  "zip",
  "godot-pck",
  "qt-rcc",
  "unityfs",
  "wxapkg",
  "jimage",
  "tar",
  "ar",
  "dotnet-resources",
  "dds",
  "glb",
  "ktx",
  "ktx2",
  "ogg-opus",
  "riff-xma2",
  "bink2",
  "vulkan-pipeline-cache",
  "uimage",
  "nso",
  "nro",
  "android-boot-image",
  "android-dtbo",
  "android-ota-payload",
  "android-vbmeta",
  "android-sparse-image",
  "android-super-image",
  "ubi-image",
  "romfs",
  "ext4",
  "erofs",
  "iso9660",
  "uefi",
  "intel-hex",
  "srec",
  "esp-image",
  "uf2",
  "dfuse",
  "amiga-hunk",
  "bflt",
  "fit",
  "windows-prefetch",
  "swf",
  "mcuboot",
  "qualcomm-mbn",
  "apple-img4",
  "apple-pef",
  "mql-program",
  "esp8266-image",
  "ntfs-mft",
  "systemd-journal",
  "auditd-log",
  "kubernetes-audit-log",
  "mach-o-universal",
  "mach-o",
  "elf",
  "pe",
  "dos-mz",
  "plist",
  "evtx",
  "nettrace",
  "windows-minidump",
  "sqlite",
  "windows-shortcut",
  "python-pyc",
  "delphi-map",
  "maven-pom",
  "openapi-json",
  "jvm-class",
  "baml",
  "devicetree",
  "esp-nvs",
  "deb",
  "labview-rsrc",
  "hermes-bytecode",
  "directory",
  "file",
  "unknown",
]);

const artifactByteRangeSchema = z.object({
  offset: z.int().min(0),
  length: z.int().min(0),
});

const artifactCommandSchema = z.object({
  tool: z.string().min(1),
  arguments: z.array(z.string()),
  tool_version: z.string().nullable(),
  executable_sha256: sha256Schema.nullable(),
  exit_code: z.int().nullable(),
  effects: z.array(z.enum(["read", "write", "mount"])),
});

export type ArtifactCommand = z.infer<typeof artifactCommandSchema>;

export const artifactNodeSchema = z.object({
  artifact_id: artifactIdSchema,
  format: artifactContentFormatSchema,
  sha256: sha256Schema,
  size: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  media_type: z.string().min(1).nullable(),
  architecture: z.string().min(1).nullable(),
  content_state: z.enum(["materialized", "embedded", "virtual"]),
  limitations: z.array(z.string()),
});

export const artifactLinkTargetSchema = z.strictObject({
  text: z.string().nullable(),
  hex: z.string().regex(/^(?:[a-f0-9]{2})*$/u),
});
export type ArtifactLinkTarget = z.infer<typeof artifactLinkTargetSchema>;

export const artifactOccurrenceSchema = z.object({
  occurrence_id: occurrenceIdSchema,
  artifact_id: artifactIdSchema.nullable(),
  parent_occurrence_id: occurrenceIdSchema.nullable(),
  relationship_coverage: completeOrUnknownCoverageSchema.exactOptional(),
  logical_path: boundedRelativePathSchema,
  entry_kind: z.enum(["file", "directory", "symlink", "slice", "metadata"]),
  artifact_kind: artifactKindSchema,
  artifact_format: artifactFormatSchema,
  declared_size: z.int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  compressed_size: z.int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  executable: z.boolean().nullable(),
  encrypted: z.boolean(),
  unpacked: z.boolean().exactOptional(),
  hash_status: z.enum(["verified", "mismatched", "not-hashed", "unavailable"]),
  source_location: artifactByteRangeSchema.nullable(),
  source_path: z.string().exactOptional(),
  declared_integrity: artifactIntegrityClaimSchema.exactOptional(),
  format_metadata: artifactFormatMetadataSchema.exactOptional(),
  link_target: artifactLinkTargetSchema.exactOptional(),
  limitations: z.array(z.string()),
});

const integrityContradictionBaseSchema = z.object({
  contradiction_id: contradictionIdSchema,
  occurrence_id: occurrenceIdSchema,
  parent_artifact_id: artifactIdSchema,
  logical_path: boundedRelativePathSchema,

  entry_kind: z.enum(["file", "slice"]),
  unpacked: z.boolean(),
  trust: z.literal("observed-untrusted"),
  provenance: z.literal("container-integrity-metadata-versus-observed-bytes"),
  limitations: z.array(z.string()).min(1),
});

export const integrityContradictionSchema = z.union([
  integrityContradictionBaseSchema.extend({
    ...artifactSha256PairSchema.shape,
    signing_explanation: signedAfterPackingExplanationSchema.exactOptional(),
  }),
  integrityContradictionBaseSchema.extend(artifactMd5PairSchema.shape),
  integrityContradictionBaseSchema.extend(artifactSha1PairSchema.shape),
  integrityContradictionBaseSchema.extend(artifactDfuCrc32PairSchema.shape),
  integrityContradictionBaseSchema.extend(artifactCrc32PairSchema.shape),
  integrityContradictionBaseSchema.extend(artifactNuitkaCrc32PairSchema.shape),
]);

export const artifactEdgeSchema = z.object({
  edge_id: edgeIdSchema,
  ordinal: z.int().min(0),
  parent_artifact_id: artifactIdSchema,
  relation: z.enum([
    "contains",
    "extracts",
    "slice-of",
    "embeds",
    "loads",
    "maps-source",
    "derived-from",
  ]),
  occurrence_id: occurrenceIdSchema,
  producer: artifactCommandSchema.nullable(),
});

export const artifactGraphManifestSchema = z.object({
  manifest_id: manifestIdSchema,
  root_artifact_id: artifactIdSchema,
  root_sha256: sha256Schema,
  root_format: artifactFormatSchema,
  graph_sha256: sha256Schema,
  node_count: z.int().min(1),
  occurrence_count: z.int().min(1),
  edge_count: z.int().min(0),
});

export const artifactInventoryCoverageSchema = z.strictObject({
  scope: z.enum(["root", "container-entries"]),
  status: completeOrUnknownCoverageSchema,
});
export type ArtifactInventoryCoverage = z.infer<
  typeof artifactInventoryCoverageSchema
>;

export const artifactInventoryResultSchema = z.strictObject({
  effective_limits: artifactReaderLimitsSchema
    .exactOptional()
    .describe(
      "Accepted resource policy when selected; each format group applies only if that format is encountered. Not measured process memory or confirmation every reader ran.",
    ),
  manifest: artifactGraphManifestSchema,
  root_digest: directoryRootDigestSchema
    .exactOptional()
    .describe(
      "A directory root's content-addressed tree digest. Complete only when every member was examined; partial names why and has no digest.",
    ),
  nodes: z.array(artifactNodeSchema),
  occurrences: z.array(artifactOccurrenceSchema),
  edges: z.array(artifactEdgeSchema),
  provenance: z.array(artifactCommandSchema),
  ines: inesInventorySchema.exactOptional(),
  nuitka: nuitkaInventorySchema.exactOptional(),
  integrity_contradictions: z.array(integrityContradictionSchema),
  coverage: artifactInventoryCoverageSchema,
  limitations: z.array(z.string()),
});

const extractedArtifactSchema = z.object({
  artifact_id: artifactIdSchema,
  relative_path: boundedRelativePathSchema,
  sha256: sha256Schema,
  bytes_written: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  created: z.boolean(),
  limitations: z
    .array(z.string())
    .min(1)
    .exactOptional()
    .describe(
      "The inventory occurrence's own limitations, such as a case-folding collision or a normalized member name; absent when it has none",
    ),
});

const artifactExtractionManifestSchema = z.object({
  extraction_id: extractionIdSchema,
  source_manifest_id: manifestIdSchema,
  selected_occurrence_ids: z.array(occurrenceIdSchema),
  files_sha256: sha256Schema,
  output_root_alias: z.literal("$OUTPUT_ROOT"),
});

export const artifactExtractionResultSchema = z.object({
  effective_limits: artifactReaderLimitsSchema.exactOptional(),
  manifest: artifactGraphManifestSchema,
  extraction_manifest: artifactExtractionManifestSchema,
  output_root: z.string().min(1),
  artifacts: z.array(extractedArtifactSchema),
  containment_verified: z.boolean(),
  cleanup: z.object({
    attempted: z.boolean(),
    verified: z.boolean(),
    residual_paths: z.array(boundedRelativePathSchema),
  }),
  coverage: artifactInventoryCoverageSchema,
  provenance: z.array(artifactCommandSchema),
  integrity_contradictions: z.array(integrityContradictionSchema),
  limitations: z.array(z.string()),
  nuitka: nuitkaExtractionFactsSchema.exactOptional(),
});

export type ArtifactNode = z.infer<typeof artifactNodeSchema>;

export type ArtifactEdge = z.infer<typeof artifactEdgeSchema>;

export type ArtifactOccurrence = z.infer<typeof artifactOccurrenceSchema>;

export const artifactRootOccurrence = (inventory: {
  readonly occurrences: readonly ArtifactOccurrence[];
}): ArtifactOccurrence | undefined =>
  inventory.occurrences.find(({ logical_path }) => logical_path === ".");

export const artifactOccurrenceRelationshipCoverage = (
  occurrence: ArtifactOccurrence,
) => occurrence.relationship_coverage ?? "unknown";

export type IntegrityContradiction = z.infer<
  typeof integrityContradictionSchema
>;

export type ArtifactGraphManifest = z.infer<typeof artifactGraphManifestSchema>;

export type ArtifactInventoryResult = z.infer<
  typeof artifactInventoryResultSchema
>;

export type ArtifactExtractionResult = z.infer<
  typeof artifactExtractionResultSchema
>;
