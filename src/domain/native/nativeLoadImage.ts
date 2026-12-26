import { z } from "zod";
import { nativeMetadataRecoverySummarySchema } from "./nativeMetadataRecovery.js";
import { jsonValueSchema } from "../jsonValue.js";
import { binaryArchitectureSchema } from "../rawBinary.js";
import {
  RAW_ENTRY_BASES,
  RAW_ENTRY_ISA_MODES,
  RAW_ENTRY_ROLES,
  architectureVariantSchema,
} from "../architectureVariant.js";
import { nativeAddressObservationSchema } from "./nativeAddress.js";

const integer = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const hexBytes = z.string().regex(/^(?:[a-f0-9]{2})*$/u);

export const nativeLoadImageObservationSchema = z.strictObject({
  metadata_recovery: z.array(nativeMetadataRecoverySummarySchema).optional(),
  executable_format: z.string().min(1),
  language_id: z.string().min(1),
  compiler_spec_id: z.string().min(1),
  image_base: nativeAddressObservationSchema,
  default_address_space: z.string().min(1),
  source_files: z.array(
    z.strictObject({
      name: z.string(),
      size: integer,
      original_sha256: digest,
      modified_sha256: digest,
    }),
  ),
  mappings: z.array(
    z.strictObject({
      block: z.string(),
      start: nativeAddressObservationSchema,
      end: nativeAddressObservationSchema,
      address_space: z.string().min(1),
      initialized: z.boolean(),
      loaded: z.boolean(),
      overlay: z.boolean(),
      readable: z.boolean(),
      writable: z.boolean(),
      executable: z.boolean(),
      length: integer.min(1),
      source_file_index: integer.nullable(),
      file_offset: integer.nullable(),
      sha256: digest.nullable(),
    }),
  ),
  relocations: z.array(
    z.strictObject({
      address: nativeAddressObservationSchema,
      segment: integer.max(0xffff).nullable(),
      offset: integer.max(0xffff).nullable(),
      status: z.string().min(1),
      type: z.int(),
      symbol: z.string().nullable(),
      values: z.array(
        z.int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
      ),
      original_bytes_hex: hexBytes.nullable(),
      memory_bytes_hex: hexBytes.nullable(),
    }),
  ),
  entry_points: z.array(nativeAddressObservationSchema),
  entry_context: z.array(
    z.strictObject({
      address: nativeAddressObservationSchema,
      registers: z.array(
        z.strictObject({
          name: z.string().min(1),
          value_hex: z
            .string()
            .regex(/^0x[a-f0-9]+$/u)
            .nullable(),
        }),
      ),
    }),
  ),
});

export const nativeLoadImageCheckSchema = z.strictObject({
  name: z.string().min(1),
  matched: z.boolean(),
  expected: jsonValueSchema,
  observed: jsonValueSchema,
  file_offset: integer.nullable(),
  address: nativeAddressObservationSchema.nullable(),
});

export const nativeUnsupportedLoadImageSchema = z.strictObject({
  status: z.literal("unsupported"),
  reason: z.string().min(1),
  observations: nativeLoadImageObservationSchema,
  limitations: z.array(z.string().min(1)),
});
const dosLoadImageEntrySchema = z.strictObject({
  relative_segment: integer.max(0xffff),
  offset: integer.max(0xffff),
  linear_address: nativeAddressObservationSchema,
});
const dosLoadImageFacts = {
  target_sha256: digest,
  header_bytes: integer,
  module_bytes: integer,
  overlay_bytes: integer,
  observations: nativeLoadImageObservationSchema,
  checks: z.array(nativeLoadImageCheckSchema),
  limitations: z.array(z.string().min(1)),
};
const comLoadAddressSchema = z.string().regex(/^[0-9a-f]{4}:[0-9a-f]{4}$/u);
const comLoaderFallbackSchema = z.strictObject({
  loader: z.literal("ComLoader"),
  reason: z.enum(["filename_extension", "mz_signature", "recognition_score"]),
});
const comMeasuredIdentity = {
  format: z.literal("dos-com"),
  loader: z.enum(["ComLoader", "BinaryLoader"]).optional(),
  load_address: comLoadAddressSchema.optional(),
  loader_fallback: comLoaderFallbackSchema.optional(),
};

export const nativeDosMzLoadImageSchema = z.strictObject({
  status: z.enum(["verified", "mismatch"]),
  format: z.literal("dos-mz"),
  load_segment: integer.max(0xffff),
  entry: dosLoadImageEntrySchema,
  ...dosLoadImageFacts,
});
const comVerifiedFacts = {
  status: z.literal("verified"),
  format: z.literal("dos-com"),
  ...dosLoadImageFacts,
};
const comVerifiedEntry = (linearAddress: "0x100" | "0x10100") =>
  z.strictObject({
    relative_segment: z.literal(0),
    offset: z.literal(0x100),
    linear_address: z.literal(linearAddress),
  });
export const nativeDosComVerifiedComLoaderLoadImageSchema = z.strictObject({
  ...comVerifiedFacts,
  loader: z.literal("ComLoader"),
  load_address: z.literal("0000:0100"),
  load_segment: z.literal(0),
  entry: comVerifiedEntry("0x100"),
});
export const nativeDosComVerifiedBinaryLoaderLoadImageSchema = z.strictObject({
  ...comVerifiedFacts,
  loader: z.literal("BinaryLoader"),
  load_address: z.literal("1000:0100"),
  loader_fallback: comLoaderFallbackSchema,
  load_segment: z.literal(0x1000),
  entry: comVerifiedEntry("0x10100"),
});
export const nativeDosComMismatchLoadImageSchema = z.strictObject({
  status: z.literal("mismatch"),
  ...comMeasuredIdentity,
  load_segment: integer.max(0xffff).optional(),
  entry: dosLoadImageEntrySchema.optional(),
  ...dosLoadImageFacts,
});
export const nativeDosLoadImageSchema = z.union([
  nativeDosMzLoadImageSchema,
  nativeDosComVerifiedComLoaderLoadImageSchema,
  nativeDosComVerifiedBinaryLoaderLoadImageSchema,
  nativeDosComMismatchLoadImageSchema,
]);
export const nativeRawLoadImageSchema = z.strictObject({
  status: z.enum(["verified", "mismatch"]),
  format: z.literal("raw-binary"),
  target_sha256: digest,
  architecture: binaryArchitectureSchema,
  language_id: z.string().min(1),
  compiler_spec_id: z.string().min(1),
  base_address: nativeAddressObservationSchema,
  file_bytes: integer.min(1),
  entry: z.strictObject({
    address: nativeAddressObservationSchema,
    file_offset: z.literal(0),
  }),
  observations: nativeLoadImageObservationSchema,
  checks: z.array(nativeLoadImageCheckSchema),
  limitations: z.array(z.string().min(1)),
});
export const nativeSegmentsLoadImageSchema = z.strictObject({
  status: z.enum(["verified", "mismatch"]),
  layout: z.literal("segments"),
  version: z.literal(1),
  format: z.literal("raw-binary"),
  target_sha256: digest,
  architecture: binaryArchitectureSchema,
  architecture_variant: architectureVariantSchema.exactOptional(),
  language_id: z.string().min(1),
  compiler_spec_id: z.string().min(1),
  file_bytes: integer.min(1),
  segments: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        address: nativeAddressObservationSchema,
        size: integer.min(1),
        backing: z.strictObject({
          kind: z.literal("source-range"),
          source: integer,
          offset: integer,
        }),
      }),
    )
    .min(1),
  entries: z
    .array(
      z.strictObject({
        address: nativeAddressObservationSchema,
        isa_mode: z.enum(RAW_ENTRY_ISA_MODES).exactOptional(),
        role: z.enum(RAW_ENTRY_ROLES),
        basis: z.enum(RAW_ENTRY_BASES),
      }),
    )
    .min(1),
  vector_table: z
    .strictObject({
      address: nativeAddressObservationSchema,
      initial_stack_pointer: z.string().regex(/^0x[0-9a-f]{8}$/u),
      reset_vector: z.string().regex(/^0x[0-9a-f]{8}$/u),
    })
    .exactOptional(),
  observations: nativeLoadImageObservationSchema,
  checks: z.array(nativeLoadImageCheckSchema),
  limitations: z.array(z.string().min(1)),
});
export const nativeDolLoadImageSchema = z.strictObject({
  status: z.enum(["verified", "mismatch"]),
  format: z.literal("gamecube-dol"),
  target_sha256: digest,
  architecture: z.literal("powerpc"),
  language_id: z.string().min(1),
  compiler_spec_id: z.string().min(1),
  file_bytes: integer.min(1),
  entry: z.strictObject({ address: nativeAddressObservationSchema }),
  sections: z.array(
    z.strictObject({
      kind: z.enum(["text", "data"]),
      index: integer,
      file_offset: nativeAddressObservationSchema,
      address: nativeAddressObservationSchema,
      size: nativeAddressObservationSchema,
    }),
  ),
  bss: z.strictObject({
    address: nativeAddressObservationSchema,
    size: nativeAddressObservationSchema,
  }),
  observations: nativeLoadImageObservationSchema,
  checks: z.array(nativeLoadImageCheckSchema),
  limitations: z.array(z.string().min(1)),
});

const nativeDecodedRegionSchema = z.strictObject({
  address: nativeAddressObservationSchema,
  size: integer.min(1),
  sha256: digest,
  backing: z.strictObject({
    kind: z.literal("decoded-region"),
    ordinal: integer,
    first_line: integer.min(1),
    last_line: integer.min(1),
    record_count: integer.min(1),
  }),
});

export const nativeIntelHexLoadImageSchema = z.strictObject({
  status: z.enum(["verified", "mismatch"]),
  format: z.literal("intel-hex-program"),
  target_sha256: digest,
  packed_sha256: digest,
  architecture: z.literal("arm"),
  architecture_variant: architectureVariantSchema,
  language_id: z.string().min(1),
  compiler_spec_id: z.string().min(1),
  decoded_bytes: integer.min(1),
  regions: z.array(nativeDecodedRegionSchema).min(1),
  entry: z.strictObject({
    address: nativeAddressObservationSchema,
    isa_mode: z.literal("thumb"),
    role: z.literal("reset"),
    basis: z.literal("vector-table"),
  }),
  vector_table: nativeSegmentsLoadImageSchema.shape.vector_table.unwrap(),
  observations: nativeLoadImageObservationSchema.extend({
    mappings: z.array(
      nativeLoadImageObservationSchema.shape.mappings.element.extend({
        file_offset: z.null(),
      }),
    ),
  }),
  checks: z.array(nativeLoadImageCheckSchema.extend({ file_offset: z.null() })),
  limitations: z.array(z.string().min(1)),
});

/** Read-only native image verification; verified applies only to declared coverage. */
export const nativeLoadImageSchema = z.union([
  nativeUnsupportedLoadImageSchema,
  nativeDosLoadImageSchema,
  nativeRawLoadImageSchema,
  nativeSegmentsLoadImageSchema,
  nativeDolLoadImageSchema,
  nativeIntelHexLoadImageSchema,
]);

export type NativeLoadImage = z.infer<typeof nativeLoadImageSchema>;
export type NativeLoadImageObservation = z.infer<
  typeof nativeLoadImageObservationSchema
>;

export const normalizeNativeLoadImageObservation = (
  observation: NativeLoadImageObservation,
): NativeLoadImageObservation => ({
  ...observation,
  entry_context: observation.entry_context.filter(
    ({ registers }) => registers.length > 0,
  ),
});

export type NativeLoadImageCheck = z.infer<typeof nativeLoadImageCheckSchema>;

export const nativeLoadImagePartialObservationSchema = z.discriminatedUnion(
  "stage",
  [
    z.strictObject({
      kind: z.literal("native-load-image"),
      stage: z.literal("measured"),
      observations: nativeLoadImageObservationSchema,
    }),
    z.strictObject({
      kind: z.literal("native-load-image"),
      stage: z.literal("completed"),
      result: nativeLoadImageSchema,
    }),
  ],
);
export type NativeLoadImagePartialObservation = z.infer<
  typeof nativeLoadImagePartialObservationSchema
>;
