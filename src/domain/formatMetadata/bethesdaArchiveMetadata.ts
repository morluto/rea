import { z } from "zod";

import { offset, uint16, uint32 } from "./primitives.js";

export const bethesdaCompressionSchema = z.enum([
  "none",
  "zlib",
  "lz4",
  "xmem",
]);
export type BethesdaCompression = z.infer<typeof bethesdaCompressionSchema>;

export const bethesdaArchiveMetadataSchema = z.strictObject({
  kind: z.literal("bethesda-archive"),
  variant: z.enum(["bsa", "ba2-general", "ba2-textures"]),
  version: uint32,
  file_size: offset,
  declared_file_count: uint32,
  directory_count: uint32.nullable(),
  archive_flags: uint32.nullable(),
  content_flags: uint16.nullable(),
  codec: bethesdaCompressionSchema.exclude(["none"]),
});
export type BethesdaArchiveMetadata = z.infer<
  typeof bethesdaArchiveMetadataSchema
>;

export const bethesdaArchiveEntryMetadataSchema = z.strictObject({
  kind: z.literal("bethesda-archive-entry"),
  index: uint32,
  stored_name: z.string().nullable(),
  stored_name_hex: z
    .string()
    .regex(/^(?:[0-9a-f]{2})+$/u)
    .exactOptional(),
  name_hash: z.string().regex(/^(?:[0-9a-f]{16}|[0-9a-f]{24})$/u),
  compression: bethesdaCompressionSchema,
});
export type BethesdaArchiveEntryMetadata = z.infer<
  typeof bethesdaArchiveEntryMetadataSchema
>;
