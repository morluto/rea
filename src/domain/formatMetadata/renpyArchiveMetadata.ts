import { z } from "zod";

import { offset, uint32 } from "./primitives.js";

export const renpyArchiveMetadataSchema = z.strictObject({
  kind: z.literal("renpy-archive"),
  version: z.enum(["2.0", "3.0"]),
  file_size: offset,
  index_offset: offset,
  index_key: uint32.nullable(),
  index_bytes: offset,
  file_count: uint32,
});
export type RenpyArchiveMetadata = z.infer<typeof renpyArchiveMetadataSchema>;

export const renpyArchiveEntryMetadataSchema = z.strictObject({
  kind: z.literal("renpy-archive-entry"),
  index: uint32,
  stored_name: z.string(),
  segment_count: uint32,
});
export type RenpyArchiveEntryMetadata = z.infer<
  typeof renpyArchiveEntryMetadataSchema
>;
