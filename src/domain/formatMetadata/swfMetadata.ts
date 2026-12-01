import { z } from "zod";

export const swfSignatureSchema = z.enum(["FWS", "CWS", "ZWS"]);
export type SwfSignature = z.infer<typeof swfSignatureSchema>;

export const swfMetadataSchema = z.strictObject({
  kind: z.literal("swf"),
  signature: swfSignatureSchema.exclude(["ZWS"]),
  version: z.int().positive().max(255),
  normalized_bytes: z.int().min(8),
  normalized_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  stage_twips: z.strictObject({
    x_min: z.int(),
    x_max: z.int(),
    y_min: z.int(),
    y_max: z.int(),
  }),
  frame_rate_raw: z.int().min(0).max(0xffff),
  frame_rate: z.number().min(0),
  frame_count: z.int().min(0).max(0xffff),
  action_script_3: z.boolean().nullable(),
  top_level_tag_counts: z.array(
    z.strictObject({
      code: z.int().min(0).max(1023),
      count: z.int().positive(),
    }),
  ),
});

export const swfBinaryDataMetadataSchema = z.strictObject({
  kind: z.literal("swf-binary-data"),
  character_id: z.int().min(1).max(0xffff),
  symbol_names: z.array(z.string()),
  normalized_tag_offset: z.int().min(8),
  normalized_payload_offset: z.int().min(8),
  nested_swf_signature: swfSignatureSchema.nullable(),
});

export type SwfMetadata = z.infer<typeof swfMetadataSchema>;
export type SwfBinaryDataMetadata = z.infer<typeof swfBinaryDataMetadataSchema>;
