import { z } from "zod";

export const swfSignatureSchema = z.enum(["FWS", "CWS", "ZWS"]);
export type SwfSignature = z.infer<typeof swfSignatureSchema>;

export const swfMetadataSchema = z.strictObject({
  kind: z.literal("swf"),
  signature: swfSignatureSchema,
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

const amfValue = z.strictObject({
  parent: z.int().nonnegative().nullable(),
  key: z.union([z.string(), z.int().nonnegative()]).nullable(),
  encoding: z.literal(3).exactOptional(),
  fixed: z.boolean().exactOptional(),
  type_name: z.string().exactOptional(),
  weak_keys: z.boolean().exactOptional(),
  kind: z.enum([
    "integer",
    "byte-array",
    "vector-int",
    "vector-uint",
    "vector-double",
    "vector-object",
    "dictionary",
    "xml-document",
    "number",
    "boolean",
    "string",
    "null",
    "undefined",
    "object",
    "typed-object",
    "array",
    "ecma-array",
    "date",
    "xml",
    "reference",
  ]),
  value: z.union([z.string(), z.number(), z.boolean()]).nullable(),
});
export type SwfAmfValue = z.infer<typeof amfValue>;

const amfPacket = z.strictObject({
  version: z.literal([0, 3]),
  headers: z.array(
    z.strictObject({
      name: z.string(),
      must_understand: z.boolean(),
      values: z.array(amfValue),
    }),
  ),
  messages: z.array(
    z.strictObject({
      target_uri: z.string(),
      response_uri: z.string(),
      values: z.array(amfValue),
    }),
  ),
});
export type SwfAmfPacket = z.infer<typeof amfPacket>;

export const swfBinaryDataMetadataSchema = z.strictObject({
  kind: z.literal("swf-binary-data"),
  character_id: z.int().min(1).max(0xffff),
  symbol_names: z.array(z.string()),
  normalized_tag_offset: z.int().min(8),
  normalized_payload_offset: z.int().min(8),
  nested_swf_signature: swfSignatureSchema.nullable(),
  amf: amfPacket.exactOptional(),
});

const conversionLimits = z
  .array(
    z.strictObject({
      parameter: z.enum([
        "artifact_limits.swf.tag_count",
        "artifact_limits.swf.movie_bytes",
        "artifact_limits.expanded_bytes",
      ]),
      effective: z.int().nonnegative(),
      required_at_least: z.int().positive(),
    }),
  )
  .min(1)
  .max(2);
export type SwfConversionLimits = z.infer<typeof conversionLimits>;

export const swfImageMetadataSchema = z.strictObject({
  kind: z.literal("swf-image"),
  tag_code: z.literal([6, 20, 21, 35, 36, 90]),
  bitmap_format: z.int().min(0).max(255).exactOptional(),
  deblock_raw: z.int().min(0).max(0xffff).exactOptional(),
  character_id: z.int().min(1).max(0xffff).nullable(),
  normalized_tag_offset: z.int().min(8),
  normalized_payload_offset: z.int().min(8),
  normalized_removed_markers_offset: z.int().min(8).exactOptional(),
  conversion: z.enum([
    "embedded",
    "jpeg",
    "malformed",
    "unsupported",
    "png",
    "limited",
  ]),
  conversion_limits: conversionLimits.exactOptional(),
  image_format: z.enum(["jpeg", "png", "gif"]).nullable(),
  width: z.int().positive().nullable(),
  height: z.int().positive().nullable(),
});
export type SwfImageMetadata = z.infer<typeof swfImageMetadataSchema>;

export const swfImageAlphaMetadataSchema = z.strictObject({
  kind: z.literal("swf-image-alpha"),
  tag_code: z.literal([35, 90]),
  character_id: z.int().min(1).max(0xffff),
  normalized_tag_offset: z.int().min(8),
  normalized_payload_offset: z.int().min(8),
  width: z.int().positive(),
  height: z.int().positive(),
  encoding: z.enum(["zlib", "png"]),
  conversion: z.enum(["png", "malformed", "limited"]).exactOptional(),
  conversion_limits: conversionLimits.exactOptional(),
});
export type SwfImageAlphaMetadata = z.infer<typeof swfImageAlphaMetadataSchema>;

export const swfShapeMetadataSchema = z.strictObject({
  kind: z.literal("swf-shape"),
  character_id: z.int().min(1).max(0xffff).nullable(),
  tag_code: z.literal([2, 22, 32, 46, 83, 84]),
  morph_endpoint: z.enum(["start", "end"]).exactOptional(),
  normalized_tag_offset: z.int().min(8),
  normalized_payload_offset: z.int().min(8),
  conversion: z.enum(["svg", "malformed", "unsupported", "limited"]),
  conversion_limits: conversionLimits.exactOptional(),
});
export type SwfShapeMetadata = z.infer<typeof swfShapeMetadataSchema>;

export const swfSoundMetadataSchema = z.strictObject({
  kind: z.literal("swf-sound"),
  conversion_limits: conversionLimits.exactOptional(),
  character_id: z.int().min(1).max(0xffff),
  normalized_tag_offset: z.int().min(8),
  normalized_payload_offset: z.int().min(8),
  sound_format: z.int().min(0).max(15),
  rate_code: z.int().min(0).max(3),
  sample_bits: z.literal([8, 16]),
  channels: z.literal([1, 2]),
  sample_count: z.int().min(0).max(0xffff_ffff),
  wave_rate_hz: z.literal([5512, 11025, 22050, 44100]).exactOptional(),
  seek_samples: z.int().min(-32768).max(32767).nullable(),
});
export type SwfSoundMetadata = z.infer<typeof swfSoundMetadataSchema>;

export const swfSoundBlockMetadataSchema = swfSoundMetadataSchema
  .pick({
    conversion_limits: true,
    normalized_tag_offset: true,
    normalized_payload_offset: true,
    sound_format: true,
    rate_code: true,
    sample_bits: true,
    channels: true,
    seek_samples: true,
  })
  .extend({
    kind: z.literal("swf-sound-block"),
    normalized_header_offset: z.int().min(8),
    header_code: z.literal([18, 45]),
    sprite_id: z.int().min(1).max(0xffff).nullable(),
    frame: z.int().positive(),
    samples_per_block: z.int().min(0).max(0xffff),
    latency_seek: z.int().min(-32768).max(32767).nullable(),
    sample_count: z.int().min(0).max(0xffff).nullable(),
  });
export type SwfSoundBlockMetadata = z.infer<typeof swfSoundBlockMetadataSchema>;

export const swfSoundStreamMetadataSchema = swfSoundBlockMetadataSchema
  .pick({
    normalized_header_offset: true,
    header_code: true,
    sprite_id: true,
    rate_code: true,
    sample_bits: true,
    channels: true,
    samples_per_block: true,
    latency_seek: true,
  })
  .extend({
    kind: z.literal("swf-sound-stream"),
    sound_format: z.literal([0, 1, 2, 3]),
    wave_rate_hz: swfSoundMetadataSchema.shape.wave_rate_hz,
    first_frame: z.int().positive(),
    last_frame: z.int().positive(),
    block_count: z.int().positive(),
    sample_count: z.int().nonnegative(),
  });
export type SwfSoundStreamMetadata = z.infer<
  typeof swfSoundStreamMetadataSchema
>;

const swfScriptSourceSchema = z.union([
  z.strictObject({ status: z.literal("inferred"), source: z.string() }),
  z.strictObject({
    status: z.enum(["limited", "unsupported", "malformed"]),
    offset: z.int().nonnegative(),
  }),
]);
export type SwfScriptSource = z.infer<typeof swfScriptSourceSchema>;

const abcDefaultSchema = z.strictObject({
  kind: z.int().min(0).max(255),
  index: z.int().min(0).max(0x3fff_ffff),
  source: z.string().nullable(),
});

const abcTraitSchema = z.strictObject({
  name: z.string().nullable(),
  kind: z.enum([
    "slot",
    "method",
    "getter",
    "setter",
    "class",
    "function",
    "const",
  ]),
  method_index: z.int().nonnegative().nullable(),
  class_index: z.int().nonnegative().nullable(),
  is_final: z.boolean().exactOptional(),
  is_override: z.boolean().exactOptional(),
  default_value: abcDefaultSchema.exactOptional(),
  declared_type: z.string().nullable(),
});

const abcSignature = {
  method_index: z.int().nonnegative(),
  name: z.string().nullable(),
  parameters: z.array(
    z.strictObject({
      name: z.string().nullable(),
      declared_type: z.string().nullable(),
      default_value: abcDefaultSchema.exactOptional(),
    }),
  ),
  return_type: z.string().nullable(),
  argument_array: z.enum(["arguments", "rest"]).exactOptional(),
};

const abcSchema = z.union([
  z.strictObject({
    status: z.literal("decoded"),
    major: z.literal(46),
    minor: z.literal(16),
    method_count: z.int().nonnegative(),
    script_initializers: z.array(z.int().nonnegative()),
    script_traits: z.array(z.array(abcTraitSchema)).exactOptional(),
    classes: z.array(
      z.strictObject({
        name: z.string().nullable(),
        kind: z.enum(["class", "interface"]).exactOptional(),
        is_sealed: z.boolean().exactOptional(),
        is_final: z.boolean().exactOptional(),
        base: z.string().nullable(),
        interfaces: z.array(z.string().nullable()),
        instance_initializer: z.int().nonnegative(),
        class_initializer: z.int().nonnegative(),
        instance_traits: z.array(abcTraitSchema),
        class_traits: z.array(abcTraitSchema),
      }),
    ),
    methods_without_bodies: z
      .array(z.strictObject(abcSignature))
      .exactOptional(),
    methods: z.array(
      z.strictObject({
        ...abcSignature,
        parameters: abcSignature.parameters.exactOptional(),
        return_type: abcSignature.return_type.exactOptional(),
        code_offset: z.int().nonnegative(),
        code_bytes: z.int().nonnegative(),
        reconstruction: swfScriptSourceSchema,
      }),
    ),
  }),
  z.strictObject({
    status: z.enum(["unsupported", "malformed", "limited"]),
    offset: z.int().nonnegative(),
  }),
]);
export type SwfAbc = z.infer<typeof abcSchema>;

export const SWF_CLIP_EVENTS = [
  "load",
  "enterFrame",
  "unload",
  "mouseMove",
  "mouseDown",
  "mouseUp",
  "keyDown",
  "keyUp",
  "data",
  "initialize",
  "press",
  "release",
  "releaseOutside",
  "rollOver",
  "rollOut",
  "dragOver",
  "dragOut",
  "keyPress",
  "construct",
] as const;

export const swfScriptMetadataSchema = z.strictObject({
  kind: z.literal("swf-script"),
  tag_code: z.literal([7, 12, 26, 34, 59, 70, 72, 82, 94]),
  timeline: z
    .strictObject({
      sprite_id: z.int().positive().max(0xffff).nullable(),
      frame: z.int().positive(),
    })
    .nullable()
    .exactOptional(),
  clip: z
    .strictObject({
      character_id: z.int().positive().max(0xffff).nullable(),
      depth: z.int().positive().max(0xffff),
      event_flags: z.int().positive().max(0x7ffff),
      key_code: z.int().min(0).max(255).nullable(),
      events: z.array(z.enum(SWF_CLIP_EVENTS)),
    })
    .exactOptional(),
  button: z
    .strictObject({
      character_id: z.int().positive().max(0xffff),
      conditions: z.int().nonnegative().max(0xffff).nullable(),
      key_code: z.int().positive().max(127).nullable(),
      events: z.array(
        z.enum([
          "rollOver",
          "rollOut",
          "press",
          "release",
          "dragOut",
          "dragOver",
          "releaseOutside",
          "idleToOverDown",
          "overDownToIdle",
        ]),
      ),
    })
    .nullable()
    .exactOptional(),
  normalized_tag_offset: z.int().min(8),
  normalized_payload_offset: z.int().min(8),
  init_sprite_id: z.int().min(0).max(0xffff).nullable(),
  abc_flags: z.int().min(0).max(0xffff_ffff).nullable(),
  abc_name: z.string().nullable(),
  handler_header: z.string().exactOptional(),
  reconstruction: swfScriptSourceSchema.nullable().exactOptional(),
  abc: abcSchema.nullable().exactOptional(),
});

export type SwfScriptMetadata = z.infer<typeof swfScriptMetadataSchema>;
export type SwfMetadata = z.infer<typeof swfMetadataSchema>;
export type SwfBinaryDataMetadata = z.infer<typeof swfBinaryDataMetadataSchema>;
