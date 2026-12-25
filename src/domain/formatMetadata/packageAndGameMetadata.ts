import { z } from "zod";
import { jsonRecordSchema } from "../jsonRecord.js";
import { jsonValueSchema } from "../jsonValue.js";
import { offset, sha256Hex, uint16, uint32, uint8 } from "./primitives.js";

export const godotPckMetadataSchema = z.strictObject({
  kind: z.literal("godot-pck"),
  format_version: uint32,
  engine_major: uint32,
  engine_minor: uint32,
  engine_patch: uint32,
  pack_start: offset,
  pack_end: offset,
  embedded: z.boolean(),
  pack_flags: uint32,
  file_base: offset,
  directory_start: offset,
  declared_file_count: uint32,
  directory_status: z.enum(["available", "encrypted", "sparse-bundle"]),
});
export type GodotPckMetadata = z.infer<typeof godotPckMetadataSchema>;

export const godotPckEntryMetadataSchema = z.strictObject({
  kind: z.literal("godot-pck-entry"),
  index: uint32,
  source_path: z.string(),
  declared_offset: offset,
  flags: uint32,
  md5_status: z.enum(["declared", "all-zero"]),
});

export const unityFsMetadataSchema = z.strictObject({
  kind: z.literal("unityfs"),
  signature: z.string(),
  format_version: uint32,
  player_version: z.string(),
  engine_version: z.string(),
  declared_size: offset,
  flags: uint32,
  blocks_info_compressed_size: uint32,
  blocks_info_uncompressed_size: uint32,
  blocks_info_at_end: z.boolean(),
  data_start: offset.nullable(),
  block_count: uint32.nullable(),
  data_hash: z.string().nullable(),
  directory_status: z.enum([
    "available",
    "encrypted",
    "unsupported-compression",
    "unsupported-layout",
  ]),
});
export type UnityFsMetadata = z.infer<typeof unityFsMetadataSchema>;

export const unityFsEntryMetadataSchema = z.strictObject({
  kind: z.literal("unityfs-entry"),
  index: uint32,
  source_path: z.string(),
  declared_offset: offset,
  flags: uint32,
});

export const wxapkgMetadataSchema = z.strictObject({
  kind: z.literal("wxapkg"),
  info: uint32.nullable(),
  index_length: uint32.nullable(),
  data_length: uint32.nullable(),
  file_count: uint32.nullable(),
  directory_status: z.enum(["available", "encrypted"]),
});
export type WxapkgMetadata = z.infer<typeof wxapkgMetadataSchema>;

export const wxapkgEntryMetadataSchema = z.strictObject({
  kind: z.literal("wxapkg-entry"),
  index: uint32,
  source_path: z.string(),
  declared_offset: offset,
});

export const pyInstallerMetadataSchema = z.strictObject({
  kind: z.literal("pyinstaller"),
  layout_version: z.enum(["2.0", "2.1"]),
  archive_start: offset,
  archive_size: offset,
  cookie_offset: offset,
  toc_offset: offset,
  toc_size: offset,
  entry_count: offset,
  runtime_option_count: offset,
  external_dependency_count: offset,
  python_version_raw: uint32,
  python_major: uint32.nullable(),
  python_minor: uint32.nullable(),
  python_library: z.string().nullable(),
  encryption_marker_present: z.boolean(),
});
export type PyInstallerMetadata = z.infer<typeof pyInstallerMetadataSchema>;

export const pyInstallerEntryMetadataSchema = z.strictObject({
  kind: z.literal("pyinstaller-entry"),
  container: z.enum(["carchive", "pyz"]),
  container_name: z.string().nullable(),
  index: offset,
  source_name: z.string(),
  type_code: z.union([z.string().length(1), uint32]),
  relative_offset: offset,
  directory_record_offset: offset.nullable(),
  directory_record_size: offset.nullable(),
  compression_flag: z.union([z.literal(0), z.literal(1)]),
  bytecode_header: z.enum(["not-bytecode", "unknown", "derived"]),
  bytecode_magic: z
    .string()
    .regex(/^[0-9a-f]{8}$/u)
    .nullable(),
  pyz_status: z.enum(["not-pyz", "decoded", "opaque"]),
  pyz_sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .nullable(),
  pyz_python_magic: z
    .string()
    .regex(/^[0-9a-f]{8}$/u)
    .nullable(),
  pyz_python_version: z.string().nullable(),
  pyz_entry_count: offset.nullable(),
  encryption_source: z.literal("carchive-marker").nullable(),
  dependency_status: z
    .enum(["unresolved", "invalid-reference"])
    .exactOptional(),
  dependency_archive: z.string().nullable().exactOptional(),
  dependency_member: z.string().nullable().exactOptional(),
});
export type PyInstallerEntryMetadata = z.infer<
  typeof pyInstallerEntryMetadataSchema
>;

export const dotnetBundleEntryMetadataSchema = z.strictObject({
  kind: z.literal("dotnet-bundle-entry"),
  major_version: uint32,
  minor_version: uint32,
  file_type: z.number().int().min(0).max(255),
});

export const nodeSeaMetadataSchema = z.strictObject({
  kind: z.literal("node-sea"),
  magic: z.literal(0x143da20),
  flags: uint32,
  disable_experimental_sea_warning: z.boolean(),
  use_snapshot: z.boolean(),
  use_code_cache: z.boolean(),
  include_assets: z.boolean(),
  include_exec_argv: z.boolean(),
  exec_argv_extension: z.enum(["none", "env", "cli"]),
  exec_argv: z.array(z.string()),
  main_code_format: z.enum(["commonjs", "module"]).exactOptional(),
  code_path: z.string(),
  carrier: z.enum(["mach-o", "elf", "pe"]),
  blob_offset: offset,
  blob_length: offset,
  fuse_state: z.enum(["set", "unset", "absent", "conflicting"]),
  fuse_sentinel: z.string().nullable(),
  fuse_contradiction: z.string().nullable(),
});
export type NodeSeaMetadata = z.infer<typeof nodeSeaMetadataSchema>;
export type NodeSeaMainCodeFormat = NonNullable<
  NodeSeaMetadata["main_code_format"]
>;

export const nodeSeaEntryMetadataSchema = z.strictObject({
  kind: z.literal("node-sea-entry"),
  role: z.enum(["main-script", "snapshot", "code-cache", "asset"]),
  source_path: z.string(),
  index: uint32,
});

const bunHex = z
  .string()
  .regex(/^[0-9a-f]+$/u)
  .nullable();

export const bunStandaloneMetadataSchema = z.strictObject({
  kind: z.literal("bun-standalone"),
  layout_revision: z.enum(["bun-1.3.3", "bun-1.3.9"]),
  carrier: z.enum([
    "mach-o-section",
    "pe-section",
    "elf-section",
    "appended-trailer",
  ]),
  payload_offset: offset,
  payload_length: offset,
  module_count: uint32,
  entry_point_id: uint32,
  entry_point_source_name: z.string().nullable(),
  entry_point_logical_path: z.string().nullable(),
  compile_exec_argv: z.string().nullable(),
  compile_exec_argv_hex: bunHex,
  flags: uint32,
});
export type BunStandaloneMetadata = z.infer<typeof bunStandaloneMetadataSchema>;

export const bunStandaloneEntryMetadataSchema = z.strictObject({
  kind: z.literal("bun-standalone-entry"),
  index: uint32,
  region: z.enum(["contents", "sourcemap", "bytecode", "module-info"]),
  source_name: z.string().nullable(),
  source_name_hex: bunHex,
  encoding: uint32,
  encoding_name: z.enum(["binary", "latin1", "utf8", "utf16"]).nullable(),
  loader: uint32,
  loader_name: z.string().nullable(),
  module_format: uint32,
  module_format_name: z.enum(["none", "esm", "cjs"]).nullable(),
  side: uint32,
  side_name: z.enum(["server", "client"]).nullable(),
  entry_point: z.boolean(),
  sourcemap_bytes: offset,
  bytecode_bytes: offset,
  module_info_bytes: offset,
  bytecode_origin: z.string().nullable(),
  bytecode_origin_hex: bunHex,
});
export type BunStandaloneEntryMetadata = z.infer<
  typeof bunStandaloneEntryMetadataSchema
>;

const denoListingSchema = z.enum(["listed", "unsupported"]);

const denoEnvVarSchema = z.strictObject({
  name: z.string(),
  value: z.string(),
  value_byte_length: offset,
});

export const denoStandaloneMetadataSchema = z.strictObject({
  kind: z.literal("deno-standalone"),
  carrier: z.enum(["mach-o", "elf", "pe"]),
  embedding: z.enum([
    "mach-o-section",
    "mach-o-intel-trailer",
    "elf-note",
    "pe-resource",
  ]),
  section_offset: offset,
  section_length: offset,
  entrypoint_key: z.string(),
  argv: z.array(z.string()).nullable(),
  v8_flags: z.array(z.string()).nullable(),
  permissions: jsonRecordSchema(jsonValueSchema).nullable(),
  unstable_config: jsonRecordSchema(jsonValueSchema).nullable(),
  app_name: z.string().nullable(),
  self_extracting: z.string().nullable(),
  npm_snapshot_byte_length: offset,
  env_var_count: uint32.nullable(),
  env_vars: z.array(denoEnvVarSchema).nullable(),
  ca_data: z.array(z.number().int().min(0).max(255)).nullable(),
  ca_data_byte_length: offset.nullable(),
  specifier_count: uint32,
  specifier_byte_length: offset,
  specifier_listing: denoListingSchema,
  redirect_count: uint32,
  redirect_byte_length: offset,
  redirect_listing: denoListingSchema,
  remote_module_count: uint32,
  remote_module_byte_length: offset,
  remote_module_listing: denoListingSchema,
  vfs_header_byte_length: offset,
  vfs_file_data_byte_length: offset,
  vfs_listing: denoListingSchema,
  vfs_case_sensitivity: z.enum(["sensitive", "insensitive"]).nullable(),
});
export type DenoStandaloneMetadata = z.infer<
  typeof denoStandaloneMetadataSchema
>;

export const denoStandaloneEntryMetadataSchema = z.strictObject({
  kind: z.literal("deno-standalone-entry"),
  role: z.enum([
    "vfs-file",
    "vfs-transpiled",
    "vfs-cjs-export-analysis",
    "vfs-source-map",
    "vfs-symlink",
    "remote-module",
    "remote-transpiled",
    "remote-source-map",
    "remote-cjs-export-analysis",
  ]),
  index: uint32,
  source_path: z.string().nullable(),
  entry_point: z.boolean(),
  executable: z.boolean(),
  is_valid_utf8: z.boolean().nullable(),
  symlink_dest_parts: z.array(z.string()).nullable(),
  media_type: z.number().int().min(0).max(255).nullable(),
  media_type_name: z.string().nullable(),
});
export type DenoStandaloneEntryMetadata = z.infer<
  typeof denoStandaloneEntryMetadataSchema
>;

export const tarMetadataSchema = z.strictObject({
  kind: z.literal("tar"),
  /** `gzip` when the tar stream is the RFC 1952 decompression of the file. */
  compression: z.enum(["none", "gzip"]),
  dialects: z.array(z.enum(["gnu", "ustar"])),
  pax_headers: offset,
  member_count: offset,
  tar_stream_bytes: offset,
  end_state: z.enum(["end-marker", "eof", "malformed", "truncated"]),
  end_offset: offset,
  trailing_nonzero_bytes: offset,
});
export type TarMetadata = z.infer<typeof tarMetadataSchema>;

export const tarEntryMetadataSchema = z.strictObject({
  kind: z.literal("tar-entry"),
  header_offset: offset,
  data_offset: offset,
  typeflag: z.string().length(1),
  mode: z.int().min(0).max(0o7777),
  uid: offset.nullable(),
  gid: offset.nullable(),
  mtime: z.int().nullable(),
  uname: z.string().nullable(),
  gname: z.string().nullable(),
  link_name: z.string().nullable(),
});

const switchExtentSchema = z.strictObject({ offset: uint32, size: uint32 });

export const switchExecutableMetadataSchema = z.strictObject({
  kind: z.literal("switch-executable"),
  format: z.enum(["nso", "nro"]),
  version: uint32,
  flags: uint32,
  unknown_flags: uint32,
  module_id: z.string().regex(/^[0-9a-f]{64}$/u),
  bss_size: uint32,
  mod0_offset: uint32.nullable(),
  mod0_present: z.boolean().nullable(),
  embedded: switchExtentSchema,
  dynstr: switchExtentSchema,
  dynsym: switchExtentSchema,
  image_size: uint32.nullable(),
  asset_section: z.strictObject({ offset, version: uint32 }).nullable(),
});
export type SwitchExecutableMetadata = z.infer<
  typeof switchExecutableMetadataSchema
>;

export const switchExecutableEntryMetadataSchema = z.strictObject({
  kind: z.literal("switch-executable-entry"),
  role: z.enum(["text", "rodata", "data", "icon", "nacp", "romfs"]),
  file_offset: offset,
  memory_offset: offset.nullable(),
  file_size: offset,
  compressed: z.boolean(),
  declared_sha256: sha256Hex.nullable(),
  observed_sha256: sha256Hex.nullable(),
  hash_status: z.enum(["match", "mismatch", "not-checked", "unavailable"]),
});
export type SwitchExecutableEntryMetadata = z.infer<
  typeof switchExecutableEntryMetadataSchema
>;

const amigaHunkMemorySchema = z.enum(["any", "chip", "fast", "extended"]);

const amigaHunkLimitationSchema = z.strictObject({
  kind: z.enum([
    "unknown-block",
    "truncated",
    "missing-end",
    "size-mismatch",
    "relocation-target",
    "relocation-offset",
    "trailing-bytes",
    "padding",
    "header",
    "missing-body",
  ]),
  offset: offset,
  detail: z.string(),
});

const amigaHunkRecordSchema = z.strictObject({
  index: uint32,
  unit: uint32.nullable(),
  type: z.enum(["code", "data", "bss"]).nullable(),
  memory: amigaHunkMemorySchema,
  extended_flags: uint32.nullable(),
  declared_longwords: uint32.nullable(),
  stored_longwords: uint32.nullable(),
  stored_bytes: offset.nullable(),
  file_offset: offset.nullable(),
  name: z.string().nullable(),
  relocations: z.array(
    z.strictObject({
      kind: z.enum(["reloc32", "reloc32short", "drel32"]),
      target_hunk: uint32,
      count: uint32,
    }),
  ),
  symbols: z.array(z.strictObject({ name: z.string(), offset: uint32 })),
  debug: z.boolean(),
  debug_longwords: uint32,
});

export const amigaHunkMetadataSchema = z.strictObject({
  kind: z.literal("amiga-hunk"),
  file_kind: z.enum(["load", "object"]),
  resident_libraries: z.array(z.string()),
  table_size: uint32.nullable(),
  first_hunk: uint32.nullable(),
  last_hunk: uint32.nullable(),
  hunks: z.array(amigaHunkRecordSchema),
  units: z.array(
    z.strictObject({ index: uint32, name: z.string(), offset: offset }),
  ),
  limitations: z.array(amigaHunkLimitationSchema),
});
export type AmigaHunkMetadata = z.infer<typeof amigaHunkMetadataSchema>;

export const amigaHunkEntryMetadataSchema = z.strictObject({
  kind: z.literal("amiga-hunk-entry"),
  hunk: uint32,
  role: z.enum(["code", "data"]),
  memory: amigaHunkMemorySchema,
  extended_flags: uint32.nullable(),
  declared_bytes: offset,
  stored_bytes: offset,
});
export type AmigaHunkEntryMetadata = z.infer<
  typeof amigaHunkEntryMetadataSchema
>;

const megaDriveRawHex = z.string().regex(/^(?:[0-9a-f]{2})+$/u);

const megaDriveTextSchema = z.strictObject({
  text: z.string(),
  raw_hex: megaDriveRawHex,
});

const megaDriveVectorSchema = z.strictObject({
  index: uint8,
  name: z.string(),
  value: uint32,
});

const megaDriveChecksumSchema = z.strictObject({
  declared: uint16,
  computed: uint16,
  matches: z.boolean(),
  summed_bytes: offset,
});

const megaDriveAddressRangeSchema = z.strictObject({
  start: uint32,
  end: uint32,
  bus_start: uint32,
  bus_end: uint32,
});

const megaDriveExternalRamSchema = z.strictObject({
  present: z.boolean(),
  raw_hex: megaDriveRawHex,
  type: uint8.nullable(),
  battery_backed: z.boolean().nullable(),
  access: z.enum(["word", "byte-even", "byte-odd"]).nullable(),
  start: uint32.nullable(),
  end: uint32.nullable(),
});

export const megaDriveRomMetadataSchema = z.strictObject({
  kind: z.literal("mega-drive-rom"),
  layout: z.enum(["plain", "smd"]),
  system_kind: z.enum(["mega-drive", "genesis", "32x", "sega-cd", "other"]),
  system: megaDriveTextSchema,
  copyright: megaDriveTextSchema,
  domestic_title: megaDriveTextSchema,
  overseas_title: megaDriveTextSchema,
  serial: megaDriveTextSchema,
  revision: megaDriveTextSchema,
  device_support: megaDriveTextSchema,
  devices: z.array(z.string().regex(/^[046BCFJKLMPRSTV]$/u)),
  unknown_device_characters: z.string(),
  region: megaDriveTextSchema,
  region_characters: z.array(z.string().length(1)).max(16),
  region_style: z.enum(["letters", "hex", "ambiguous", "empty", "other"]),
  region_mask: uint8.nullable(),
  modem: megaDriveTextSchema,
  memo: megaDriveTextSchema,
  initial_ssp: uint32,
  reset_pc: uint32,
  reset_pc_bus: uint32,
  vectors: z.array(megaDriveVectorSchema).length(64),
  checksum: megaDriveChecksumSchema,
  rom: megaDriveAddressRangeSchema,
  ram: megaDriveAddressRangeSchema,
  external_ram: megaDriveExternalRamSchema,
  image_bytes: offset,
  smd_blocks: uint16.nullable(),
});
export type MegaDriveRomMetadata = z.infer<typeof megaDriveRomMetadataSchema>;

export const megaDriveRomEntryMetadataSchema = z.strictObject({
  kind: z.literal("mega-drive-rom-entry"),
  role: z.enum(["vectors", "header", "program"]),
  image_offset: offset,
});
export type MegaDriveRomEntryMetadata = z.infer<
  typeof megaDriveRomEntryMetadataSchema
>;
export const N64_BYTE_ORDERS = ["z64", "v64", "n64"] as const;
export const N64_CIC_IDS = [
  "6101",
  "6102/7101",
  "6103/7103",
  "6105/7105",
  "6106/7106",
  "unknown",
] as const;
export const N64_MEDIA_NAMES = [
  "cartridge",
  "64dd",
  "expandable-cartridge",
  "expandable-64dd",
  "aleck64",
] as const;
export const N64_DESTINATION_NAMES = [
  "Asia",
  "Brazil",
  "China",
  "Germany",
  "North America",
  "France",
  "Gateway 64 NTSC",
  "Netherlands",
  "Italy",
  "Japan",
  "Korea",
  "Gateway 64 PAL",
  "Canada",
  "Europe",
  "Spain",
  "Australia",
  "Scandinavia",
  "Beta",
] as const;

const n64CrcSchema = z.strictObject({
  status: z.enum(["match", "mismatch", "not-checked"]),
  declared_crc1: uint32,
  declared_crc2: uint32,
  computed_crc1: uint32.nullable(),
  computed_crc2: uint32.nullable(),
});

export const n64RomMetadataSchema = z.strictObject({
  kind: z.literal("n64-rom"),
  source_order: z.enum(N64_BYTE_ORDERS),
  rom_bytes: offset,
  pi_dom1_config: uint32,
  clock_rate: uint32,
  boot_address: uint32,
  libultra_release: uint32,
  crc: n64CrcSchema,
  ipl3_crc32: uint32.nullable(),
  cic: z.enum(N64_CIC_IDS),
  title_raw_hex: z.string().regex(/^[0-9a-f]{40}$/u),
  title_ascii: z.string().length(20),
  media_byte: uint8,
  media_name: z.enum(N64_MEDIA_NAMES).nullable(),
  cartridge_id: z.string().length(2),
  cartridge_id_hex: z.string().regex(/^[0-9a-f]{4}$/u),
  destination_byte: uint8,
  destination_code: z.string().length(1),
  destination_name: z.enum(N64_DESTINATION_NAMES).nullable(),
  version: uint8,
});
export type N64RomMetadata = z.infer<typeof n64RomMetadataSchema>;

export const n64RomEntryMetadataSchema = z.strictObject({
  kind: z.literal("n64-rom-entry"),
  role: z.enum(["header", "ipl3", "program"]),
  source_order: z.enum(N64_BYTE_ORDERS),
  decoded: z.boolean(),
});
export type N64RomEntryMetadata = z.infer<typeof n64RomEntryMetadataSchema>;

export const PSP_PBP_SLOTS = [
  "PARAM.SFO",
  "ICON0.PNG",
  "ICON1.PMF",
  "PIC0.PNG",
  "PIC1.PNG",
  "SND0.AT3",
  "DATA.PSP",
  "DATA.PSAR",
] as const;
export type PspPbpSlot = (typeof PSP_PBP_SLOTS)[number];

const pspPbpSlotSchema = z.strictObject({
  slot: z.enum(PSP_PBP_SLOTS),
  slot_index: uint8,
  offset: uint32,
  length: offset,
});

const pspPbpHexOrEmpty = z.string().regex(/^(?:[0-9a-f]{2})*$/u);

const pspPbpParamSfoEntrySchema = z.strictObject({
  key: z.string(),
  data_format: uint16,
  format_kind: z.enum(["binary", "utf8", "uint32", "unknown"]),
  data_len: uint32,
  data_max_len: uint32,
  string_value: z.string().nullable(),
  uint32_value: uint32.nullable(),
  raw_hex: pspPbpHexOrEmpty.nullable(),
});
export type PspPbpParamSfoEntry = z.infer<typeof pspPbpParamSfoEntrySchema>;

const pspPbpParamSfoSchema = z.strictObject({
  version_raw: uint32,
  version_major: uint8,
  version_minor: uint8,
  key_table_start: uint32,
  data_table_start: uint32,
  entry_count: uint32,
  title: z.string().nullable(),
  disc_id: z.string().nullable(),
  category: z.string().nullable(),
  app_ver: z.string().nullable(),
  psp_system_ver: z.string().nullable(),
  bootable: uint32.nullable(),
  parental_level: uint32.nullable(),
  entries: z.array(pspPbpParamSfoEntrySchema),
});
export type PspPbpParamSfo = z.infer<typeof pspPbpParamSfoSchema>;

export const pspPbpMetadataSchema = z.strictObject({
  kind: z.literal("psp-pbp"),
  version_raw: uint32,
  version_major: uint16,
  version_minor: uint16,
  file_bytes: offset,
  header_gap_bytes: offset,
  slots: z.array(pspPbpSlotSchema).length(8),
  param_sfo: pspPbpParamSfoSchema.nullable(),
  data_psp_kind: z.enum(["elf", "encrypted-prx", "empty", "unknown"]),
  data_psp_encrypted: z.boolean(),
  data_psp_magic_hex: z
    .string()
    .regex(/^(?:[0-9a-f]{2}){1,4}$/u)
    .nullable(),
});
export type PspPbpMetadata = z.infer<typeof pspPbpMetadataSchema>;

export const pspPbpEntryMetadataSchema = z.strictObject({
  kind: z.literal("psp-pbp-entry"),
  slot: z.enum(PSP_PBP_SLOTS),
  slot_index: uint8,
  offset: uint32,
  length: offset,
});
export type PspPbpEntryMetadata = z.infer<typeof pspPbpEntryMetadataSchema>;
