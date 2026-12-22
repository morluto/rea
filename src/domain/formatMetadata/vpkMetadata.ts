import { z } from "zod";

import { offset, uint16, uint32 } from "./primitives.js";

export const vpkMetadataSchema = z.strictObject({
  kind: z.literal("vpk"),
  format_version: z.union([z.literal(1), z.literal(2)]),
  file_bytes: offset,
  header_bytes: offset,
  tree_bytes: uint32,
  sections: z
    .strictObject({
      file_data_bytes: uint32,
      archive_md5_bytes: uint32,
      other_md5_bytes: uint32,
      signature_bytes: uint32,
    })
    .nullable(),
  entry_count: offset,
  archive_entry_count: offset,
  archive_indexes: z.array(uint16),
});
export type VpkMetadata = z.infer<typeof vpkMetadataSchema>;

export const vpkEntryMetadataSchema = z.strictObject({
  kind: z.literal("vpk-entry"),
  index: offset,
  declared_crc32: uint32,
  storage: z.enum(["tree", "data-section", "tree-and-data-section", "archive"]),
  preload_bytes: uint16,
  archive_index: uint16.nullable(),
  data_offset: uint32,
  data_bytes: uint32,
});
export type VpkEntryMetadata = z.infer<typeof vpkEntryMetadataSchema>;
