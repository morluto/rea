import { z } from "zod";

import { offset, uint8, uint16, uint32 } from "./primitives.js";

/**
 * Chromium resource pack (`.pak`, grit data pack) header. Values are as
 * stored; resource bytes are not decompressed or decoded.
 */
export const chromiumPakMetadataSchema = z.strictObject({
  kind: z.literal("chromium-pak"),
  /** Pack format version, 4 or 5. */
  version: z.union([z.literal(4), z.literal(5)]),
  /** Text encoding byte as stored. */
  encoding: uint8,
  /** Named for the three values Chromium's loader accepts. */
  encoding_name: z.enum(["binary", "utf-8", "utf-16"]),
  /** Entries in the resource table, excluding its end entry. */
  resource_count: uint32,
  /** Entries in the alias table; always 0 in version 4. */
  alias_count: uint16,
  /** Offset the end entry declares: where the last resource ends. */
  data_end: offset,
});
export type ChromiumPakMetadata = z.infer<typeof chromiumPakMetadataSchema>;

/** One resource, or one alias of a resource, in a Chromium resource pack. */
export const chromiumPakEntryMetadataSchema = z.strictObject({
  kind: z.literal("chromium-pak-entry"),
  /** The ID Chromium looks this entry up by. */
  resource_id: uint16,
  /** Resource table position of the bytes this entry serves. */
  resource_index: uint32,
  /** For an alias, the ID of the resource whose bytes it serves. */
  alias_of: uint16.nullable(),
  /** Codec named by the resource's leading bytes, as Chromium detects it. */
  compression: z.enum(["gzip", "brotli", "zstd"]).nullable(),
  /** Uncompressed size from Chromium's 8-byte brotli header; null otherwise. */
  declared_uncompressed_bytes: offset.nullable(),
});
export type ChromiumPakEntryMetadata = z.infer<
  typeof chromiumPakEntryMetadataSchema
>;
