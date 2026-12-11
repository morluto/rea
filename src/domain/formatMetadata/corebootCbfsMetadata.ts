import { z } from "zod";

export const COREBOOT_CBFS_ARCHITECTURES = [
  "x86",
  "arm",
  "aarch64",
  "mips",
  "riscv",
  "ppc64",
  "unknown",
] as const;

export type CorebootCbfsArchitecture =
  (typeof COREBOOT_CBFS_ARCHITECTURES)[number];

export const COREBOOT_CBFS_FILE_TYPES = [
  "bootblock",
  "cbfsheader",
  "legacy-stage",
  "stage",
  "self",
  "fit-payload",
  "optionrom",
  "bootsplash",
  "raw",
  "vsa",
  "mbi",
  "microcode",
  "intel-fit",
  "fsp",
  "mrc",
  "mma",
  "efi",
  "struct",
  "amdfw",
  "cmos-default",
  "spd",
  "mrc-cache",
  "cmos-layout",
  "deleted",
  "empty",
  "unknown",
] as const;

export type CorebootCbfsFileType = (typeof COREBOOT_CBFS_FILE_TYPES)[number];

export const COREBOOT_CBFS_COMPRESSIONS = [
  "none",
  "lzma",
  "lz4",
  "zstd",
  "unknown",
] as const;

export type CorebootCbfsCompression =
  (typeof COREBOOT_CBFS_COMPRESSIONS)[number];

export const COREBOOT_FMAP_FLAG_NAMES = [
  "static",
  "compressed",
  "ro",
  "preserve",
] as const;

export type CorebootFmapFlagName = (typeof COREBOOT_FMAP_FLAG_NAMES)[number];

export const corebootFmapAreaSchema = z.strictObject({
  name: z.string(),
  offset: z.number().int().nonnegative(),
  size: z.number().int().nonnegative(),
  flags_raw: z.number().int().min(0).max(0xffff),
  flags: z.array(z.enum(COREBOOT_FMAP_FLAG_NAMES)),
  present_in_file: z.boolean(),
});

export type CorebootFmapArea = z.infer<typeof corebootFmapAreaSchema>;

export const corebootFmapSummarySchema = z.strictObject({
  offset: z.number().int().nonnegative(),
  version_major: z.number().int().min(0).max(255),
  version_minor: z.number().int().min(0).max(255),
  base_address: z.string().regex(/^0x[0-9a-f]+$/u),
  declared_size: z.number().int().nonnegative(),
  name: z.string(),
  area_count: z.number().int().nonnegative(),
  omitted_area_count: z.number().int().nonnegative(),
  areas: z.array(corebootFmapAreaSchema),
});

export type CorebootFmapSummary = z.infer<typeof corebootFmapSummarySchema>;

export const corebootCbfsMasterHeaderSchema = z.strictObject({
  offset: z.number().int().nonnegative(),
  version: z.enum(["v1", "v2", "unknown"]),
  version_raw: z.number().int().nonnegative(),
  rom_size: z.number().int().nonnegative(),
  bootblock_size: z.number().int().nonnegative(),
  alignment: z.number().int().positive(),
  cbfs_offset: z.number().int().nonnegative(),
  architecture: z.enum(COREBOOT_CBFS_ARCHITECTURES),
  architecture_raw: z.number().int().nonnegative(),
});

export type CorebootCbfsMasterHeader = z.infer<
  typeof corebootCbfsMasterHeaderSchema
>;

export const corebootCbfsMetadataSchema = z.strictObject({
  kind: z.literal("coreboot-cbfs"),
  fmap: corebootFmapSummarySchema.nullable(),
  master_header: corebootCbfsMasterHeaderSchema.nullable(),
  cbfs_region_offset: z.number().int().nonnegative().nullable(),
  cbfs_region_size: z.number().int().nonnegative().nullable(),
  cbfs_alignment: z.number().int().positive(),
  file_count: z.number().int().nonnegative(),
  exposed_file_count: z.number().int().nonnegative(),
  omitted_file_count: z.number().int().nonnegative(),
  empty_entry_count: z.number().int().nonnegative(),
  deleted_entry_count: z.number().int().nonnegative(),
  compressed_file_count: z.number().int().nonnegative(),
  stage_count: z.number().int().nonnegative(),
  payload_count: z.number().int().nonnegative(),
});

export type CorebootCbfsMetadata = z.infer<typeof corebootCbfsMetadataSchema>;

export const COREBOOT_CBFS_ENTRY_UNREADABLE_FIELDS = [
  "compression",
  "decompressed_size",
  "load_address",
  "entry_offset",
  "memory_length",
  "declared_hash_algorithm",
  "declared_hash_hex",
  "payload_entry_point",
  "payload_segment_count",
  "payload_segments_compressed",
] as const;

export type CorebootCbfsEntryUnreadableField =
  (typeof COREBOOT_CBFS_ENTRY_UNREADABLE_FIELDS)[number];

/**
 * One CBFS member's declared facts. Nullable fields are genuinely absent unless
 * `unreadable_fields` identifies a field whose attribute or subheader could not
 * be decoded.
 */
export const corebootCbfsEntryMetadataSchema = z.strictObject({
  kind: z.literal("coreboot-cbfs-entry"),
  cbfs_name: z.string(),
  header_offset: z.number().int().nonnegative(),
  cbfs_type: z.enum(COREBOOT_CBFS_FILE_TYPES),
  cbfs_type_raw: z.number().int().nonnegative(),
  compression: z.enum(COREBOOT_CBFS_COMPRESSIONS),
  decompressed_size: z.number().int().nonnegative().nullable(),
  load_address: z
    .string()
    .regex(/^0x[0-9a-f]+$/u)
    .nullable(),
  entry_offset: z.number().int().nonnegative().nullable(),
  memory_length: z.number().int().nonnegative().nullable(),
  declared_hash_algorithm: z.enum(["sha1", "sha256", "sha512"]).nullable(),
  declared_hash_hex: z
    .string()
    .regex(/^[0-9a-f]+$/u)
    .nullable(),
  payload_entry_point: z
    .string()
    .regex(/^0x[0-9a-f]+$/u)
    .nullable(),
  payload_segment_count: z.number().int().nonnegative().nullable(),
  payload_segments_compressed: z.boolean().nullable(),
  unreadable_fields: z.array(z.enum(COREBOOT_CBFS_ENTRY_UNREADABLE_FIELDS)),
});

export type CorebootCbfsEntryMetadata = z.infer<
  typeof corebootCbfsEntryMetadataSchema
>;
