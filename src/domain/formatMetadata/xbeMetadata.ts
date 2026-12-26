import { z } from "zod";

import { offset, uint16, uint32 } from "./primitives.js";

const nonAsciiNameHex = z
  .string()
  .regex(/^(?:[0-9a-f]{2})+$/u)
  .exactOptional();

const xbeRegionSchema = z.enum([
  "north-america",
  "japan",
  "rest-of-world",
  "manufacturing",
]);

export const xbeCertificateSchema = z.strictObject({
  title_id: uint32,
  title_name: z.string().nullable(),
  time_date: uint32,
  allowed_media_types: uint32,
  game_region: uint32,
  regions: z.array(xbeRegionSchema),
  game_ratings: uint32,
  disk_number: uint32,
  version: uint32,
});

export const xbeLibraryVersionSchema = z.strictObject({
  name: z.string(),
  name_hex: nonAsciiNameHex,
  major: uint16,
  minor: uint16,
  build: uint16,
  qfe: uint16,
  approved: z.number().int().min(0).max(3),
  debug: z.boolean(),
});

export const xbeEntryPointCandidateSchema = z.strictObject({
  build: z.enum(["retail", "debug"]),
  address: uint32,
  section_index: offset,
});

export const xbeMetadataSchema = z.strictObject({
  kind: z.literal("xbe"),
  file_bytes: offset,
  base_address: uint32,
  headers_bytes: uint32,
  image_bytes: uint32,
  image_header_bytes: uint32,
  time_date: uint32,
  initialization_flags: uint32,
  entry_point_encoded: uint32,
  entry_point_candidates: z.array(xbeEntryPointCandidateSchema),
  kernel_thunk_encoded: uint32,
  tls_address: uint32,
  section_count: uint32,
  debug_filename: z.string().nullable(),
  debug_filename_hex: nonAsciiNameHex,
  certificate: xbeCertificateSchema.nullable(),
  library_versions: z.array(xbeLibraryVersionSchema),
});
export type XbeMetadata = z.infer<typeof xbeMetadataSchema>;

export const xbeSectionFlagsSchema = z.strictObject({
  writable: z.boolean(),
  preload: z.boolean(),
  executable: z.boolean(),
  inserted_file: z.boolean(),
  head_page_read_only: z.boolean(),
  tail_page_read_only: z.boolean(),
});

export const xbeEntryMetadataSchema = z.strictObject({
  kind: z.literal("xbe-entry"),
  role: z.enum(["header", "section"]),
  section_index: offset.nullable(),
  name: z.string().nullable(),
  name_hex: nonAsciiNameHex,
  virtual_address: uint32.nullable(),
  virtual_size: uint32.nullable(),
  raw_size: uint32.nullable(),
  flags: xbeSectionFlagsSchema.nullable(),
});
export type XbeEntryMetadata = z.infer<typeof xbeEntryMetadataSchema>;
