import { z } from "zod";

import { offset, uint32, uint8 } from "./primitives.js";

export const xnbMetadataSchema = z.strictObject({
  kind: z.literal("xnb"),
  file_bytes: offset,
  declared_file_bytes: uint32,
  platform: z.string().length(1),
  format_version: uint8,
  flags: uint8,
  hi_def: z.boolean(),
  compression: z.enum(["none", "lzx", "lz4"]),
  decompressed_bytes: uint32.nullable(),
  type_readers: z
    .array(
      z.strictObject({
        name: z.string(),
        version: z.int().min(-0x8000_0000).max(0x7fff_ffff),
      }),
    )
    .nullable(),
  shared_resource_count: uint32.nullable(),
});
export type XnbMetadata = z.infer<typeof xnbMetadataSchema>;

export const xnbEntryMetadataSchema = z.strictObject({
  kind: z.literal("xnb-entry"),
  role: z.literal("payload"),
  compression: z.enum(["none", "lzx", "lz4"]),
});
export type XnbEntryMetadata = z.infer<typeof xnbEntryMetadataSchema>;
