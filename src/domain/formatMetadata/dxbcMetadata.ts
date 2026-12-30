import { z } from "zod";
import { uint8, uint16, uint32 } from "./primitives.js";

const part = z.strictObject({
  index: uint32,
  fourcc: z.string().length(4),
  known_name: z.string(),
  offset: uint32,
  size: uint32,
  dxil: z
    .strictObject({
      program_version: z.strictObject({
        raw: uint32,
        shader_kind_id: uint16,
        shader_kind: z.string(),
        major: uint8,
        minor: uint8,
        model: z.string().nullable(),
      }),
      size_in_uint32: uint32,
      dxil_magic: z.literal("DXIL"),
      dxil_version: uint32,
      bitcode_offset: uint32,
      bitcode_size: uint32,
      has_llvm_bitcode_magic: z.boolean(),
    })
    .exactOptional(),
  rts0: z.strictObject({ version: uint32 }).exactOptional(),
  ildn: z
    .strictObject({
      flags: uint16,
      name_length: uint16,
      debug_name: z.string(),
    })
    .exactOptional(),
});
export const dxbcMetadataSchema = z.strictObject({
  kind: z.literal("dxbc"),
  version: uint32,
  total_size: uint32,
  part_count: uint32,
  digest_md5: z.string().regex(/^[0-9a-f]{32}$/u),
  parts: z.array(part),
});
export const dxbcPartMetadataSchema = part.extend({
  kind: z.literal("dxbc-part"),
});
export type DxbcMetadata = z.infer<typeof dxbcMetadataSchema>;
