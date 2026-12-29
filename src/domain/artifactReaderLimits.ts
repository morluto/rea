import { z } from "zod";
import { parameterBudgetLimit } from "./parameterBudget.js";
import { constants as bufferConstants } from "node:buffer";
import { DEFAULT_AXML_DECODE_LIMITS } from "./android/axmlDocument.js";
import { DEFAULT_ARSC_DECODE_LIMITS } from "./android/arscDocument.js";

const bytes = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
export const MAXIMUM_ARTIFACT_READER_COUNT = 0x7fffffff;

export const ARTIFACT_MEMBER_COUNT_SETTING = "artifact.member_count" as const;
export const DEFAULT_ARTIFACT_MEMBER_COUNT = 100_000;

export type ArtifactMemberCountSource = "default" | "setting" | "runtime";
export interface ArtifactMemberCount {
  readonly value: number;
  readonly source: ArtifactMemberCountSource;
}
const count = z.int().min(1).max(MAXIMUM_ARTIFACT_READER_COUNT);
const representedBytes = bytes.max(bufferConstants.MAX_STRING_LENGTH);

export const DEFAULT_BUN_READER_LIMITS = {
  payload_bytes: 256 * 1024 * 1024,
  module_count: DEFAULT_ARTIFACT_MEMBER_COUNT,
  representation_bytes: 256 * 1024 * 1024,
  metadata_read_bytes: 256 * 1024 * 1024,
  recognition_table_bytes: 1024 * 1024,
  recognition_load_command_bytes: 16 * 1024 * 1024,
  path_parts: 256,
  path_nodes: 250_000,
};
export const bunReaderLimitsSchema = z.strictObject({
  payload_bytes: bytes,
  module_count: count,
  representation_bytes: representedBytes,
  metadata_read_bytes: bytes,
  recognition_table_bytes: bytes,
  recognition_load_command_bytes: bytes,
  path_parts: count,
  path_nodes: count,
});
export type BunReaderLimits = z.output<typeof bunReaderLimitsSchema>;

export const DEFAULT_DOTNET_BUNDLE_READER_LIMITS = {
  metadata_bytes: 16 * 1024 * 1024,
  entry_count: DEFAULT_ARTIFACT_MEMBER_COUNT,
  string_bytes: 64 * 1024,
  path_parts: 256,
  path_nodes: 250_000,
  member_bytes: 512 * 1024 * 1024,
  expanded_bytes: 2 * 1024 * 1024 * 1024,
};
export const dotnetBundleReaderLimitsSchema = z.strictObject({
  metadata_bytes: bytes,
  entry_count: count,
  string_bytes: representedBytes,
  path_parts: count,
  path_nodes: count,
  member_bytes: bytes,
  expanded_bytes: bytes,
});
export type DotnetBundleReaderLimits = z.output<
  typeof dotnetBundleReaderLimitsSchema
>;

export const DEFAULT_NODE_SEA_READER_LIMITS = {
  blob_bytes: 256 * 1024 * 1024,
  asset_count: DEFAULT_ARTIFACT_MEMBER_COUNT,
  asset_name_bytes: 8 * 1024 * 1024,
  argument_count: 4096,
  argument_bytes: 1024 * 1024,
  recognition_header_count: 4096,
  recognition_load_command_bytes: 8 * 1024 * 1024,
};
export const nodeSeaReaderLimitsSchema = z.strictObject({
  blob_bytes: bytes,
  asset_count: count,
  asset_name_bytes: bytes,
  argument_count: count,
  argument_bytes: bytes,
  recognition_header_count: count,
  recognition_load_command_bytes: bytes,
});
export type NodeSeaReaderLimits = z.output<typeof nodeSeaReaderLimitsSchema>;

export const DEFAULT_GODOT_READER_LIMITS = {
  directory_bytes: 64 * 1024 * 1024,
};
export const godotReaderLimitsSchema = z.strictObject({
  directory_bytes: representedBytes,
});
export type GodotReaderLimits = z.output<typeof godotReaderLimitsSchema>;

export const DEFAULT_QT_RESOURCE_READER_LIMITS = {
  entry_count: 262_144,
  directory_bytes: 64 * 1024 * 1024,
  path_bytes: 64 * 1024 * 1024,
};
export const qtResourceReaderLimitsSchema = z.strictObject({
  entry_count: count,
  directory_bytes: bytes,
  path_bytes: bytes,
});
export type QtResourceReaderLimits = z.output<
  typeof qtResourceReaderLimitsSchema
>;

export const DEFAULT_ANDROID_VBMETA_READER_LIMITS = {
  authentication_block_bytes: 64 * 1024,
  auxiliary_block_bytes: 2 * 1024 * 1024,
  descriptor_bytes: 1024 * 1024,
  descriptor_count: 4096,
};
export const androidVbmetaReaderLimitsSchema = z.strictObject({
  authentication_block_bytes: bytes,
  auxiliary_block_bytes: bytes,
  descriptor_bytes: bytes,
  descriptor_count: count,
});
export type AndroidVbmetaReaderLimits = z.output<
  typeof androidVbmetaReaderLimitsSchema
>;

export const DEFAULT_ANDROID_SPARSE_IMAGE_READER_LIMITS = {
  chunk_count: 1_048_576,
};
export const androidSparseImageReaderLimitsSchema = z.strictObject({
  chunk_count: count,
});
export type AndroidSparseImageReaderLimits = z.output<
  typeof androidSparseImageReaderLimitsSchema
>;
export const DEFAULT_ANDROID_SUPER_IMAGE_READER_LIMITS = {
  slot_count: 4,
  metadata_bytes: 2 * 1024 * 1024,
  record_count: 8192,
};
const androidSuperImageReaderLimitsSchema = z.strictObject({
  slot_count: count.max(8),
  metadata_bytes: bytes.max(8 * 1024 * 1024),
  record_count: count.max(32_768),
});
export type AndroidSuperImageReaderLimits = z.output<
  typeof androidSuperImageReaderLimitsSchema
>;

export const DEFAULT_MEDIA_ASSET_READER_LIMITS = {
  region_count: DEFAULT_ARTIFACT_MEMBER_COUNT,
};
export const mediaAssetReaderLimitsSchema = z.strictObject({
  region_count: count,
});
export type MediaAssetReaderLimits = z.output<
  typeof mediaAssetReaderLimitsSchema
>;

export const DEFAULT_SWF_READER_LIMITS = {
  movie_bytes: 64 * 1024 * 1024,
  tag_count: 100_000,
  binary_data_count: 8192,
  symbol_bytes: 1024 * 1024,
};
export const swfReaderLimitsSchema = z.strictObject({
  movie_bytes: bytes.max(128 * 1024 * 1024),
  tag_count: count.max(200_000),
  binary_data_count: count.max(16_384),
  symbol_bytes: bytes.max(4 * 1024 * 1024),
});
export type SwfReaderLimits = z.output<typeof swfReaderLimitsSchema>;
export const DEFAULT_ISO9660_READER_LIMITS = {
  descriptor_count: 64,
  directory_depth: 64,
  record_count: 262_144,
  directory_bytes: 64 * 1024 * 1024,
  path_bytes: 64 * 1024 * 1024,
};
export const iso9660ReaderLimitsSchema = z.strictObject({
  descriptor_count: count,
  directory_depth: count,
  record_count: count,
  directory_bytes: bytes,
  path_bytes: bytes,
});
export type Iso9660ReaderLimits = z.output<typeof iso9660ReaderLimitsSchema>;

export const DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS = {
  entry_count: 262_144,
  directory_bytes: 64 * 1024 * 1024,
  path_bytes: 64 * 1024 * 1024,
  mapping_bytes: 64 * 1024 * 1024,
};
export const filesystemImageReaderLimitsSchema = z.strictObject({
  entry_count: count,
  directory_bytes: bytes,
  path_bytes: bytes,
  mapping_bytes: bytes,
});
export type FilesystemImageReaderLimits = z.output<
  typeof filesystemImageReaderLimitsSchema
>;

export const DEFAULT_ANDROID_DTBO_READER_LIMITS = {
  entry_count: 4096,
  entry_table_bytes: 16 * 1024 * 1024,
};
export const androidDtboReaderLimitsSchema = z.strictObject({
  entry_count: count,
  entry_table_bytes: representedBytes,
});
export type AndroidDtboReaderLimits = z.output<
  typeof androidDtboReaderLimitsSchema
>;

export const DEFAULT_DENO_READER_LIMITS = {
  metadata_json_bytes: 8 * 1024 * 1024,
  vfs_header_json_bytes: 32 * 1024 * 1024,
  table_records: 100_000,
  specifier_text_bytes: 8 * 1024 * 1024,
  remote_body_bytes: 256 * 1024 * 1024,
  vfs_entries: DEFAULT_ARTIFACT_MEMBER_COUNT,
  vfs_name_units: 32 * 1024 * 1024,
  retained_bytes: 256 * 1024 * 1024,
  path_parts: 256,
  path_nodes: 250_000,
};
export const denoReaderLimitsSchema = z.strictObject({
  metadata_json_bytes: representedBytes,
  vfs_header_json_bytes: representedBytes,
  table_records: count,
  specifier_text_bytes: bytes,
  remote_body_bytes: bytes,
  vfs_entries: count,
  vfs_name_units: count,
  retained_bytes: bytes,
  path_parts: count.min(2),
  path_nodes: count,
});
export type DenoReaderLimits = z.output<typeof denoReaderLimitsSchema>;

export const DEFAULT_WXAPKG_READER_LIMITS = {
  table_bytes: 16 * 1024 * 1024,
  directory_bytes: 64 * 1024 * 1024,
};
export const wxapkgReaderLimitsSchema = z.strictObject({
  table_bytes: bytes,
  directory_bytes: bytes,
});
export type WxapkgReaderLimits = z.output<typeof wxapkgReaderLimitsSchema>;

export const DEFAULT_JIMAGE_READER_LIMITS = {
  index_bytes: 64 * 1024 * 1024,
  directory_bytes: 256 * 1024 * 1024,
};
export const jimageReaderLimitsSchema = z.strictObject({
  index_bytes: bytes,
  directory_bytes: bytes,
});
export type JimageReaderLimits = z.output<typeof jimageReaderLimitsSchema>;

export const DEFAULT_ZIP_READER_LIMITS = {
  member_count: DEFAULT_ARTIFACT_MEMBER_COUNT,
};
export const zipReaderLimitsSchema = z.strictObject({
  member_count: count,
});

export const DEFAULT_AR_READER_LIMITS = {
  header_count: DEFAULT_ARTIFACT_MEMBER_COUNT,
  name_bytes: 4096,
  name_table_bytes: 4 * 1024 * 1024,
  retained_name_bytes: 8 * 1024 * 1024,
};
export const arReaderLimitsSchema = z.strictObject({
  header_count: count,
  name_bytes: representedBytes,
  name_table_bytes: representedBytes,
  retained_name_bytes: bytes,
});
export type ArReaderLimits = z.output<typeof arReaderLimitsSchema>;

export const DEFAULT_DOTNET_ASSEMBLY_READER_LIMITS = {
  resource_count: DEFAULT_ARTIFACT_MEMBER_COUNT,
  metadata_bytes: 64 * 1024 * 1024,
  representation_bytes: 64 * 1024 * 1024,
  retained_name_bytes: 16 * 1024 * 1024,
};
export const dotnetAssemblyReaderLimitsSchema = z.strictObject({
  resource_count: count,
  metadata_bytes: representedBytes,
  representation_bytes: representedBytes,
  retained_name_bytes: bytes,
});
export type DotnetAssemblyReaderLimits = z.output<
  typeof dotnetAssemblyReaderLimitsSchema
>;

export const DEFAULT_DOTNET_RESOURCES_READER_LIMITS = {
  resource_count: DEFAULT_ARTIFACT_MEMBER_COUNT,
  type_count: 4096,
  header_bytes: 16 * 1024 * 1024,
  retained_name_bytes: 16 * 1024 * 1024,
};
export const dotnetResourcesReaderLimitsSchema = z.strictObject({
  resource_count: count,
  type_count: count,
  header_bytes: representedBytes,
  retained_name_bytes: bytes,
});
export type DotnetResourcesReaderLimits = z.output<
  typeof dotnetResourcesReaderLimitsSchema
>;

export const DEFAULT_TAR_READER_LIMITS = {
  extended_header_bytes: 1024 * 1024,
  metadata_bytes: 64 * 1024 * 1024,
};
export const tarReaderLimitsSchema = z.strictObject({
  extended_header_bytes: representedBytes,
  metadata_bytes: bytes,
});
export type TarReaderLimits = z.output<typeof tarReaderLimitsSchema>;

export const DEFAULT_UBI_IMAGE_READER_LIMITS = {
  eraseblock_bytes: 16 * 1024 * 1024,
  eraseblock_count: 262_144,
};
export const ubiImageReaderLimitsSchema = z.strictObject({
  eraseblock_bytes: bytes.max(64 * 1024 * 1024),
  eraseblock_count: count.max(1_048_576),
});
export type UbiImageReaderLimits = z.output<typeof ubiImageReaderLimitsSchema>;

export const AUDIT_LOG_FILE_PARAMETER = {
  "auditd-log": "artifact_limits.auditd_log.file_bytes",
  "kubernetes-audit-log": "artifact_limits.kubernetes_audit_log.file_bytes",
} as const satisfies Readonly<Record<string, ArtifactReaderLimitParameter>>;

const DEFAULT_AUDIT_LOG_FILE_BYTES = 4 * 1024 ** 3;
export const DEFAULT_AUDITD_LOG_READER_LIMITS = {
  file_bytes: DEFAULT_AUDIT_LOG_FILE_BYTES,
};
const auditdLogReaderLimitsSchema = z.strictObject({
  file_bytes: bytes,
});
export type AuditdLogReaderLimits = z.output<
  typeof auditdLogReaderLimitsSchema
>;

export const DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS = {
  file_bytes: DEFAULT_AUDIT_LOG_FILE_BYTES,
  line_bytes: 4 * 1024 * 1024,
};
export const MAX_KUBERNETES_AUDIT_LINE_BYTES = 16 * 1024 * 1024;
const kubernetesAuditLogReaderLimitsSchema = z.strictObject({
  file_bytes: bytes,
  line_bytes: bytes.max(MAX_KUBERNETES_AUDIT_LINE_BYTES),
});
export type KubernetesAuditLogReaderLimits = z.output<
  typeof kubernetesAuditLogReaderLimitsSchema
>;

export const DEFAULT_AXML_READER_LIMITS = {
  file_bytes: DEFAULT_AXML_DECODE_LIMITS.fileBytes,
  strings: DEFAULT_AXML_DECODE_LIMITS.strings,
  string_bytes: DEFAULT_AXML_DECODE_LIMITS.stringBytes,
  elements: DEFAULT_AXML_DECODE_LIMITS.elements,
  attributes: DEFAULT_AXML_DECODE_LIMITS.attributes,
  namespaces: DEFAULT_AXML_DECODE_LIMITS.namespaces,
  depth: DEFAULT_AXML_DECODE_LIMITS.depth,
  output_bytes: DEFAULT_AXML_DECODE_LIMITS.outputBytes,
};
export const axmlReaderLimitsSchema = z.strictObject({
  file_bytes: bytes,
  strings: count,
  string_bytes: representedBytes,
  elements: count,
  attributes: count,
  namespaces: count,
  depth: count,
  output_bytes: representedBytes,
});
export type AxmlReaderLimits = z.output<typeof axmlReaderLimitsSchema>;

export const DEFAULT_ARSC_READER_LIMITS = {
  file_bytes: DEFAULT_ARSC_DECODE_LIMITS.fileBytes,
  packages: DEFAULT_ARSC_DECODE_LIMITS.packages,
  strings: DEFAULT_ARSC_DECODE_LIMITS.strings,
  string_bytes: DEFAULT_ARSC_DECODE_LIMITS.stringBytes,
  entries: DEFAULT_ARSC_DECODE_LIMITS.entries,
  output_bytes: DEFAULT_ARSC_DECODE_LIMITS.outputBytes,
};
export const arscReaderLimitsSchema = z.strictObject({
  file_bytes: bytes,
  packages: count,
  strings: count,
  string_bytes: representedBytes,
  entries: count,
  output_bytes: representedBytes,
});
export type ArscReaderLimits = z.output<typeof arscReaderLimitsSchema>;

const filesystemImageLimitsInput = z.strictObject({
  entry_count:
    filesystemImageReaderLimitsSchema.shape.entry_count.exactOptional(),
  directory_bytes:
    filesystemImageReaderLimitsSchema.shape.directory_bytes.exactOptional(),
  path_bytes:
    filesystemImageReaderLimitsSchema.shape.path_bytes.exactOptional(),
  mapping_bytes:
    filesystemImageReaderLimitsSchema.shape.mapping_bytes.exactOptional(),
});

export const artifactReaderLimitsInputSchema = z.strictObject({
  bun: z
    .strictObject({
      payload_bytes: bunReaderLimitsSchema.shape.payload_bytes.exactOptional(),
      module_count: bunReaderLimitsSchema.shape.module_count.exactOptional(),
      representation_bytes:
        bunReaderLimitsSchema.shape.representation_bytes.exactOptional(),
      metadata_read_bytes:
        bunReaderLimitsSchema.shape.metadata_read_bytes.exactOptional(),
      recognition_table_bytes:
        bunReaderLimitsSchema.shape.recognition_table_bytes.exactOptional(),
      recognition_load_command_bytes:
        bunReaderLimitsSchema.shape.recognition_load_command_bytes.exactOptional(),
      path_parts: bunReaderLimitsSchema.shape.path_parts.exactOptional(),
      path_nodes: bunReaderLimitsSchema.shape.path_nodes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `Bun admission; omitted fields use ${JSON.stringify(DEFAULT_BUN_READER_LIMITS)}. Recognition limits precede graph decoding; payload, retained representation and physical metadata-read work are independent.`,
    ),
  dotnet_bundle: z
    .strictObject({
      metadata_bytes:
        dotnetBundleReaderLimitsSchema.shape.metadata_bytes.exactOptional(),
      entry_count:
        dotnetBundleReaderLimitsSchema.shape.entry_count.exactOptional(),
      string_bytes:
        dotnetBundleReaderLimitsSchema.shape.string_bytes.exactOptional(),
      path_parts:
        dotnetBundleReaderLimitsSchema.shape.path_parts.exactOptional(),
      path_nodes:
        dotnetBundleReaderLimitsSchema.shape.path_nodes.exactOptional(),
      member_bytes:
        dotnetBundleReaderLimitsSchema.shape.member_bytes.exactOptional(),
      expanded_bytes:
        dotnetBundleReaderLimitsSchema.shape.expanded_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `.NET bundle admission; omitted fields use ${JSON.stringify(DEFAULT_DOTNET_BUNDLE_READER_LIMITS)}. String bytes apply to paths and bundle IDs; member bytes bound stored and expanded members; expanded bytes bound aggregate work.`,
    ),
  node_sea: z
    .strictObject({
      blob_bytes: nodeSeaReaderLimitsSchema.shape.blob_bytes.exactOptional(),
      asset_count: nodeSeaReaderLimitsSchema.shape.asset_count.exactOptional(),
      asset_name_bytes:
        nodeSeaReaderLimitsSchema.shape.asset_name_bytes.exactOptional(),
      argument_count:
        nodeSeaReaderLimitsSchema.shape.argument_count.exactOptional(),
      argument_bytes:
        nodeSeaReaderLimitsSchema.shape.argument_bytes.exactOptional(),
      recognition_header_count:
        nodeSeaReaderLimitsSchema.shape.recognition_header_count.exactOptional(),
      recognition_load_command_bytes:
        nodeSeaReaderLimitsSchema.shape.recognition_load_command_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `Node SEA admission; omitted fields use ${JSON.stringify(DEFAULT_NODE_SEA_READER_LIMITS)}. Asset-name and argument bytes are aggregate decoded text budgets. Recognition limits apply before blob decoding.`,
    ),
  godot: z
    .strictObject({
      directory_bytes:
        godotReaderLimitsSchema.shape.directory_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `Godot directory representation admission; omitted fields use ${JSON.stringify(DEFAULT_GODOT_READER_LIMITS)}. Applies before path allocation and again to retained metadata.`,
    ),
  qt_rcc: z
    .strictObject({
      entry_count:
        qtResourceReaderLimitsSchema.shape.entry_count.exactOptional(),
      directory_bytes:
        qtResourceReaderLimitsSchema.shape.directory_bytes.exactOptional(),
      path_bytes: qtResourceReaderLimitsSchema.shape.path_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `Qt resource admission; omitted fields use ${JSON.stringify(DEFAULT_QT_RESOURCE_READER_LIMITS)}. Directory bytes bound the tree and name tables.`,
    ),
  android_vbmeta: z
    .strictObject({
      authentication_block_bytes:
        androidVbmetaReaderLimitsSchema.shape.authentication_block_bytes.exactOptional(),
      auxiliary_block_bytes:
        androidVbmetaReaderLimitsSchema.shape.auxiliary_block_bytes.exactOptional(),
      descriptor_bytes:
        androidVbmetaReaderLimitsSchema.shape.descriptor_bytes.exactOptional(),
      descriptor_count:
        androidVbmetaReaderLimitsSchema.shape.descriptor_count.exactOptional(),
    })
    .exactOptional()
    .describe(
      `Android vbmeta admission; omitted fields use ${JSON.stringify(DEFAULT_ANDROID_VBMETA_READER_LIMITS)}. Header-declared block and descriptor-table sizes are admitted before the image is read; the descriptor count bounds the descriptor walk.`,
    ),
  axml: z
    .strictObject({
      file_bytes: axmlReaderLimitsSchema.shape.file_bytes.exactOptional(),
      strings: axmlReaderLimitsSchema.shape.strings.exactOptional(),
      string_bytes: axmlReaderLimitsSchema.shape.string_bytes.exactOptional(),
      elements: axmlReaderLimitsSchema.shape.elements.exactOptional(),
      attributes: axmlReaderLimitsSchema.shape.attributes.exactOptional(),
      namespaces: axmlReaderLimitsSchema.shape.namespaces.exactOptional(),
      depth: axmlReaderLimitsSchema.shape.depth.exactOptional(),
      output_bytes: axmlReaderLimitsSchema.shape.output_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `AXML admission; omitted fields use ${JSON.stringify(DEFAULT_AXML_READER_LIMITS)}. String bytes apply per pool; output bytes bound the decoded document text.`,
    ),
  arsc: z
    .strictObject({
      file_bytes: arscReaderLimitsSchema.shape.file_bytes.exactOptional(),
      packages: arscReaderLimitsSchema.shape.packages.exactOptional(),
      strings: arscReaderLimitsSchema.shape.strings.exactOptional(),
      string_bytes: arscReaderLimitsSchema.shape.string_bytes.exactOptional(),
      entries: arscReaderLimitsSchema.shape.entries.exactOptional(),
      output_bytes: arscReaderLimitsSchema.shape.output_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `ARSC admission; omitted fields use ${JSON.stringify(DEFAULT_ARSC_READER_LIMITS)}. String bytes apply per pool; output bytes bound the projected XML.`,
    ),
  android_sparse_image: z
    .strictObject({
      chunk_count:
        androidSparseImageReaderLimitsSchema.shape.chunk_count.exactOptional(),
    })
    .exactOptional()
    .describe(
      `Android sparse image admission; omitted fields use ${JSON.stringify(DEFAULT_ANDROID_SPARSE_IMAGE_READER_LIMITS)}. The declared total_chunks is admitted before the chunk walk; it bounds walked chunk headers and the retained expansion plan.`,
    ),
  android_super_image: z
    .strictObject({
      slot_count:
        androidSuperImageReaderLimitsSchema.shape.slot_count.exactOptional(),
      metadata_bytes:
        androidSuperImageReaderLimitsSchema.shape.metadata_bytes.exactOptional(),
      record_count:
        androidSuperImageReaderLimitsSchema.shape.record_count.exactOptional(),
    })
    .exactOptional()
    .describe(
      `Android super image admission; omitted fields use ${JSON.stringify(DEFAULT_ANDROID_SUPER_IMAGE_READER_LIMITS)}. Metadata bytes bound the declared reservation, including raw backup slots. Record count bounds total table records examined across copies.`,
    ),
  swf: z
    .strictObject({
      movie_bytes: swfReaderLimitsSchema.shape.movie_bytes.exactOptional(),
      tag_count: swfReaderLimitsSchema.shape.tag_count.exactOptional(),
      binary_data_count:
        swfReaderLimitsSchema.shape.binary_data_count.exactOptional(),
      symbol_bytes: swfReaderLimitsSchema.shape.symbol_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `SWF admission; omitted fields use ${JSON.stringify(DEFAULT_SWF_READER_LIMITS)}. Movie bytes bound the source and normalized SWF individually. Tag count bounds movie and sprite traversal together and separately caps extracted scripts, binary-data count bounds DefineBinaryData rows, and symbol bytes bound aggregate SymbolClass tag contents and DoABC names.`,
    ),
  media_asset: z
    .strictObject({
      region_count:
        mediaAssetReaderLimitsSchema.shape.region_count.exactOptional(),
    })
    .exactOptional()
    .describe(
      `Ogg Opus, RIFF/XMA2, Bink 2 and Vulkan pipeline-cache admission; omitted fields use ${JSON.stringify(DEFAULT_MEDIA_ASSET_READER_LIMITS)}. Region count bounds the Ogg header pages and RIFF chunks walked and listed.`,
    ),
  iso9660: z
    .strictObject({
      descriptor_count:
        iso9660ReaderLimitsSchema.shape.descriptor_count.exactOptional(),
      directory_depth:
        iso9660ReaderLimitsSchema.shape.directory_depth.exactOptional(),
      record_count:
        iso9660ReaderLimitsSchema.shape.record_count.exactOptional(),
      directory_bytes:
        iso9660ReaderLimitsSchema.shape.directory_bytes.exactOptional(),
      path_bytes: iso9660ReaderLimitsSchema.shape.path_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `ISO 9660 admission; omitted fields use ${JSON.stringify(DEFAULT_ISO9660_READER_LIMITS)}. Descriptor count bounds the volume descriptor set; directory depth, record count, directory bytes and path bytes bound directory-tree traversal.`,
    ),
  ext4: filesystemImageLimitsInput
    .exactOptional()
    .describe(
      `ext2/ext3/ext4 image admission; omitted fields use ${JSON.stringify(DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS)}. Entry count, directory bytes and path bytes bound the directory tree; mapping bytes bound the blocks that say where file data is stored.`,
    ),
  erofs: filesystemImageLimitsInput
    .exactOptional()
    .describe("EROFS image admission; same fields and defaults as ext4."),
  android_dtbo: z
    .strictObject({
      entry_count:
        androidDtboReaderLimitsSchema.shape.entry_count.exactOptional(),
      entry_table_bytes:
        androidDtboReaderLimitsSchema.shape.entry_table_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `Android DTBO admission; omitted fields use ${JSON.stringify(DEFAULT_ANDROID_DTBO_READER_LIMITS)}. Entry count bounds parsed dt_table_entry rows and child entries; entry table bytes bound the buffered dt_table_entry table read.`,
    ),
  deno: z
    .strictObject({
      metadata_json_bytes:
        denoReaderLimitsSchema.shape.metadata_json_bytes.exactOptional(),
      vfs_header_json_bytes:
        denoReaderLimitsSchema.shape.vfs_header_json_bytes.exactOptional(),
      table_records: denoReaderLimitsSchema.shape.table_records.exactOptional(),
      specifier_text_bytes:
        denoReaderLimitsSchema.shape.specifier_text_bytes.exactOptional(),
      remote_body_bytes:
        denoReaderLimitsSchema.shape.remote_body_bytes.exactOptional(),
      vfs_entries: denoReaderLimitsSchema.shape.vfs_entries.exactOptional(),
      vfs_name_units:
        denoReaderLimitsSchema.shape.vfs_name_units.exactOptional(),
      retained_bytes:
        denoReaderLimitsSchema.shape.retained_bytes.exactOptional(),
      path_parts: denoReaderLimitsSchema.shape.path_parts.exactOptional(),
      path_nodes: denoReaderLimitsSchema.shape.path_nodes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `Deno compile admission; omitted fields use ${JSON.stringify(DEFAULT_DENO_READER_LIMITS)}. Table records apply to each specifier, redirect and remote-module table; VFS name units are retained UTF-16 path units; path parts (at least 2, the depth of an indexed fallback path) also select indexed fallback paths.`,
    ),
  wxapkg: z
    .strictObject({
      table_bytes: wxapkgReaderLimitsSchema.shape.table_bytes.exactOptional(),
      directory_bytes:
        wxapkgReaderLimitsSchema.shape.directory_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `wxapkg admission; omitted fields use ${JSON.stringify(DEFAULT_WXAPKG_READER_LIMITS)}. Table bytes bound the member table read; directory bytes bound its retained representation.`,
    ),
  jimage: z
    .strictObject({
      index_bytes: jimageReaderLimitsSchema.shape.index_bytes.exactOptional(),
      directory_bytes:
        jimageReaderLimitsSchema.shape.directory_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `Java runtime image (jimage) admission; omitted fields use ${JSON.stringify(DEFAULT_JIMAGE_READER_LIMITS)}. Index bytes bound the header and tables read; directory bytes bound their retained representation.`,
    ),
  zip: z
    .strictObject({
      member_count: zipReaderLimitsSchema.shape.member_count.exactOptional(),
    })
    .exactOptional()
    .describe(
      `ZIP admission; omitted fields use ${JSON.stringify(DEFAULT_ZIP_READER_LIMITS)}. Member count bounds central-directory records retained for one archive, including zero-byte members.`,
    ),
  ar: z
    .strictObject({
      header_count: arReaderLimitsSchema.shape.header_count.exactOptional(),
      name_bytes: arReaderLimitsSchema.shape.name_bytes.exactOptional(),
      name_table_bytes:
        arReaderLimitsSchema.shape.name_table_bytes.exactOptional(),
      retained_name_bytes:
        arReaderLimitsSchema.shape.retained_name_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `ar admission; omitted fields use ${JSON.stringify(DEFAULT_AR_READER_LIMITS)}. Header count includes name and symbol tables. Name bytes apply before decoding; retained bytes count source and logical names, including repeated references.`,
    ),
  dotnet_assembly: z
    .strictObject({
      resource_count:
        dotnetAssemblyReaderLimitsSchema.shape.resource_count.exactOptional(),
      metadata_bytes:
        dotnetAssemblyReaderLimitsSchema.shape.metadata_bytes.exactOptional(),
      representation_bytes:
        dotnetAssemblyReaderLimitsSchema.shape.representation_bytes.exactOptional(),
      retained_name_bytes:
        dotnetAssemblyReaderLimitsSchema.shape.retained_name_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `.NET assembly manifest resource admission; omitted fields use ${JSON.stringify(DEFAULT_DOTNET_ASSEMBLY_READER_LIMITS)}. Metadata bytes bound the CLI metadata read to list ManifestResource rows; representation bytes bound the decoded metadata rows and names; retained name bytes count every listed resource name, including names several rows share. Resource bytes are served from the file and not read into memory.`,
    ),
  dotnet_resources: z
    .strictObject({
      resource_count:
        dotnetResourcesReaderLimitsSchema.shape.resource_count.exactOptional(),
      type_count:
        dotnetResourcesReaderLimitsSchema.shape.type_count.exactOptional(),
      header_bytes:
        dotnetResourcesReaderLimitsSchema.shape.header_bytes.exactOptional(),
      retained_name_bytes:
        dotnetResourcesReaderLimitsSchema.shape.retained_name_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `.NET resource set admission; omitted fields use ${JSON.stringify(DEFAULT_DOTNET_RESOURCES_READER_LIMITS)}. Header bytes bound the headers, type table, hash and position tables and name section read before the data section; retained name bytes count every decoded UTF-16 name, including names several table entries share.`,
    ),
  tar: z
    .strictObject({
      extended_header_bytes:
        tarReaderLimitsSchema.shape.extended_header_bytes.exactOptional(),
      metadata_bytes:
        tarReaderLimitsSchema.shape.metadata_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `tar admission; omitted fields use ${JSON.stringify(DEFAULT_TAR_READER_LIMITS)}. Extended-header bytes bound one pax or GNU long-name record; metadata bytes bound retained member metadata.`,
    ),
  ubi_image: z
    .strictObject({
      eraseblock_bytes:
        ubiImageReaderLimitsSchema.shape.eraseblock_bytes.exactOptional(),
      eraseblock_count:
        ubiImageReaderLimitsSchema.shape.eraseblock_count.exactOptional(),
    })
    .exactOptional()
    .describe(
      `UBI image admission; omitted fields use ${JSON.stringify(DEFAULT_UBI_IMAGE_READER_LIMITS)}. Eraseblock bytes bound the PEB-size search window and static-evidence span; eraseblock count bounds the PEBs scanned and retained for one image.`,
    ),
  auditd_log: z
    .strictObject({
      file_bytes: auditdLogReaderLimitsSchema.shape.file_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `auditd log admission; omitted fields use ${JSON.stringify(DEFAULT_AUDITD_LOG_READER_LIMITS)}. File bytes bound the log, which is streamed rather than held in memory.`,
    ),
  kubernetes_audit_log: z
    .strictObject({
      file_bytes:
        kubernetesAuditLogReaderLimitsSchema.shape.file_bytes.exactOptional(),
      line_bytes:
        kubernetesAuditLogReaderLimitsSchema.shape.line_bytes.exactOptional(),
    })
    .exactOptional()
    .describe(
      `Kubernetes audit log admission; omitted fields use ${JSON.stringify(DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS)}. File bytes bound the log, which is streamed rather than held in memory; line bytes bound one JSON record before decoding.`,
    ),
  expanded_bytes: bytes
    .exactOptional()
    .describe(
      "Aggregate plaintext work for archive-backed readers; omitted retains the encoded-size-derived allowance. Includes repeated readable logical occurrences.",
    ),
});
export type ArtifactReaderLimitsInput = z.output<
  typeof artifactReaderLimitsInputSchema
>;
const readerLimitGroups = {
  bun: bunReaderLimitsSchema,
  dotnet_bundle: dotnetBundleReaderLimitsSchema,
  node_sea: nodeSeaReaderLimitsSchema,
  godot: godotReaderLimitsSchema,
  qt_rcc: qtResourceReaderLimitsSchema,
  android_vbmeta: androidVbmetaReaderLimitsSchema,
  android_sparse_image: androidSparseImageReaderLimitsSchema,
  android_super_image: androidSuperImageReaderLimitsSchema,
  media_asset: mediaAssetReaderLimitsSchema,
  swf: swfReaderLimitsSchema,
  iso9660: iso9660ReaderLimitsSchema,
  ext4: filesystemImageReaderLimitsSchema,
  erofs: filesystemImageReaderLimitsSchema,
  android_dtbo: androidDtboReaderLimitsSchema,
  deno: denoReaderLimitsSchema,
  wxapkg: wxapkgReaderLimitsSchema,
  jimage: jimageReaderLimitsSchema,
  zip: zipReaderLimitsSchema,
  ar: arReaderLimitsSchema,
  dotnet_assembly: dotnetAssemblyReaderLimitsSchema,
  dotnet_resources: dotnetResourcesReaderLimitsSchema,
  tar: tarReaderLimitsSchema,
  axml: axmlReaderLimitsSchema,
  arsc: arscReaderLimitsSchema,
  ubi_image: ubiImageReaderLimitsSchema,
  auditd_log: auditdLogReaderLimitsSchema,
  kubernetes_audit_log: kubernetesAuditLogReaderLimitsSchema,
} as const;

const resolvedArtifactReaderLimitsSchema = z.strictObject({
  ...readerLimitGroups,
  expanded_bytes: bytes.exactOptional(),
});
export type ArtifactReaderLimits = z.output<
  typeof resolvedArtifactReaderLimitsSchema
>;

export const artifactReaderLimitsSchema =
  resolvedArtifactReaderLimitsSchema.extend({
    android_vbmeta: androidVbmetaReaderLimitsSchema.exactOptional(),
    android_sparse_image: androidSparseImageReaderLimitsSchema.exactOptional(),
    axml: axmlReaderLimitsSchema.exactOptional(),
    arsc: arscReaderLimitsSchema.exactOptional(),
    android_super_image: androidSuperImageReaderLimitsSchema.exactOptional(),
    media_asset: mediaAssetReaderLimitsSchema.exactOptional(),
    swf: swfReaderLimitsSchema.exactOptional(),
    android_dtbo: androidDtboReaderLimitsSchema.exactOptional(),
    ar: arReaderLimitsSchema.exactOptional(),
    dotnet_assembly: dotnetAssemblyReaderLimitsSchema.exactOptional(),
    dotnet_resources: dotnetResourcesReaderLimitsSchema.exactOptional(),
    zip: zipReaderLimitsSchema.exactOptional(),
    ubi_image: ubiImageReaderLimitsSchema.exactOptional(),
    auditd_log: auditdLogReaderLimitsSchema.exactOptional(),
    kubernetes_audit_log: kubernetesAuditLogReaderLimitsSchema
      .extend({ file_bytes: bytes.exactOptional() })
      .exactOptional(),
  });

export const ARTIFACT_MEMBER_COUNT_PARAMETERS = [
  "artifact_limits.bun.module_count",
  "artifact_limits.dotnet_bundle.entry_count",
  "artifact_limits.node_sea.asset_count",
  "artifact_limits.deno.vfs_entries",
  "artifact_limits.zip.member_count",
  "artifact_limits.ar.header_count",
  "artifact_limits.dotnet_resources.resource_count",
  "artifact_limits.dotnet_assembly.resource_count",
] as const satisfies readonly ArtifactReaderLimitParameter[];

export const resolveArtifactReaderLimits = (
  selected?: ArtifactReaderLimitsInput,
  memberCount: number = DEFAULT_ARTIFACT_MEMBER_COUNT,
): ArtifactReaderLimits => ({
  bun: {
    ...DEFAULT_BUN_READER_LIMITS,
    module_count: memberCount,
    ...selected?.bun,
  },
  dotnet_bundle: {
    ...DEFAULT_DOTNET_BUNDLE_READER_LIMITS,
    entry_count: memberCount,
    ...selected?.dotnet_bundle,
  },
  node_sea: {
    ...DEFAULT_NODE_SEA_READER_LIMITS,
    asset_count: memberCount,
    ...selected?.node_sea,
  },
  godot: { ...DEFAULT_GODOT_READER_LIMITS, ...selected?.godot },
  qt_rcc: { ...DEFAULT_QT_RESOURCE_READER_LIMITS, ...selected?.qt_rcc },
  android_vbmeta: {
    ...DEFAULT_ANDROID_VBMETA_READER_LIMITS,
    ...selected?.android_vbmeta,
  },
  android_sparse_image: {
    ...DEFAULT_ANDROID_SPARSE_IMAGE_READER_LIMITS,
    ...selected?.android_sparse_image,
  },
  axml: { ...DEFAULT_AXML_READER_LIMITS, ...selected?.axml },
  arsc: { ...DEFAULT_ARSC_READER_LIMITS, ...selected?.arsc },
  android_super_image: {
    ...DEFAULT_ANDROID_SUPER_IMAGE_READER_LIMITS,
    ...selected?.android_super_image,
  },
  media_asset: {
    ...DEFAULT_MEDIA_ASSET_READER_LIMITS,
    ...selected?.media_asset,
  },
  swf: { ...DEFAULT_SWF_READER_LIMITS, ...selected?.swf },
  iso9660: { ...DEFAULT_ISO9660_READER_LIMITS, ...selected?.iso9660 },
  ext4: { ...DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS, ...selected?.ext4 },
  erofs: { ...DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS, ...selected?.erofs },
  android_dtbo: {
    ...DEFAULT_ANDROID_DTBO_READER_LIMITS,
    ...selected?.android_dtbo,
  },
  deno: {
    ...DEFAULT_DENO_READER_LIMITS,
    vfs_entries: memberCount,
    ...selected?.deno,
  },
  wxapkg: { ...DEFAULT_WXAPKG_READER_LIMITS, ...selected?.wxapkg },
  jimage: { ...DEFAULT_JIMAGE_READER_LIMITS, ...selected?.jimage },
  zip: {
    ...DEFAULT_ZIP_READER_LIMITS,
    member_count: memberCount,
    ...selected?.zip,
  },
  ar: {
    ...DEFAULT_AR_READER_LIMITS,
    header_count: memberCount,
    ...selected?.ar,
  },
  dotnet_assembly: {
    ...DEFAULT_DOTNET_ASSEMBLY_READER_LIMITS,
    resource_count: memberCount,
    ...selected?.dotnet_assembly,
  },
  dotnet_resources: {
    ...DEFAULT_DOTNET_RESOURCES_READER_LIMITS,
    resource_count: memberCount,
    ...selected?.dotnet_resources,
  },
  tar: { ...DEFAULT_TAR_READER_LIMITS, ...selected?.tar },
  ubi_image: { ...DEFAULT_UBI_IMAGE_READER_LIMITS, ...selected?.ubi_image },
  auditd_log: {
    ...DEFAULT_AUDITD_LOG_READER_LIMITS,
    ...selected?.auditd_log,
  },
  kubernetes_audit_log: {
    ...DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS,
    ...selected?.kubernetes_audit_log,
  },
  ...(selected?.expanded_bytes === undefined
    ? {}
    : { expanded_bytes: selected.expanded_bytes }),
});

export const artifactMemberCountSelected = (
  selected: ArtifactReaderLimitsInput | undefined,
  parameter: (typeof ARTIFACT_MEMBER_COUNT_PARAMETERS)[number],
): boolean => {
  switch (parameter) {
    case "artifact_limits.bun.module_count":
      return selected?.bun?.module_count !== undefined;
    case "artifact_limits.dotnet_bundle.entry_count":
      return selected?.dotnet_bundle?.entry_count !== undefined;
    case "artifact_limits.node_sea.asset_count":
      return selected?.node_sea?.asset_count !== undefined;
    case "artifact_limits.deno.vfs_entries":
      return selected?.deno?.vfs_entries !== undefined;
    case "artifact_limits.ar.header_count":
      return selected?.ar?.header_count !== undefined;
    case "artifact_limits.dotnet_resources.resource_count":
      return selected?.dotnet_resources?.resource_count !== undefined;
    case "artifact_limits.dotnet_assembly.resource_count":
      return selected?.dotnet_assembly?.resource_count !== undefined;
    case "artifact_limits.zip.member_count":
      return selected?.zip?.member_count !== undefined;
  }
};

type ReaderLimitGroup = keyof typeof readerLimitGroups;

export type ArtifactReaderLimitParameter =
  | {
      [
        Group in ReaderLimitGroup
      ]: `artifact_limits.${Group}.${keyof z.output<(typeof readerLimitGroups)[Group]> & string}`;
    }[ReaderLimitGroup]
  | "artifact_limits.expanded_bytes";

export interface ArtifactReaderLimitFact {
  readonly parameter: string;
  readonly effective_value: number;
  readonly unit: "bytes" | "count";
  readonly minimum: 1;
  readonly maximum: number;
  readonly required_value?: number | string;
  readonly lower_bound?: number | string;
  readonly applies_at: "next_operation";
  readonly agent_editable: true;
  readonly can_increase: boolean;
  readonly update_mode: "parameter";
  readonly pending_restart: false;
}

export const artifactReaderParameterLimit = (fact: ArtifactReaderLimitFact) => {
  if (
    fact.parameter !== AUDIT_LOG_FILE_PARAMETER["auditd-log"] &&
    fact.parameter !== AUDIT_LOG_FILE_PARAMETER["kubernetes-audit-log"]
  )
    return undefined;
  return parameterBudgetLimit(
    fact.parameter,
    { ...fact, default_value: DEFAULT_AUDIT_LOG_FILE_BYTES },
    fact.effective_value,
    typeof fact.required_value === "number" ? fact.required_value : undefined,
  );
};

export const artifactReaderLimitMaximum = (
  parameter: ArtifactReaderLimitParameter,
): number => {
  const [, group, field] = parameter.split(".");
  const schema =
    field === undefined
      ? bytes
      : (
          readerLimitGroups[group as ReaderLimitGroup].shape as Record<
            string,
            typeof bytes
          >
        )[field];
  const maximum = schema?.maxValue;
  if (maximum === undefined || maximum === null || !Number.isFinite(maximum))
    throw new TypeError(`${parameter} names no bounded reader admission`);
  return maximum;
};
