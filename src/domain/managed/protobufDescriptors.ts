import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { coverageStatusSchema } from "../coverage.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { managedInspectionBudgetShape } from "./managedInspectionLimits.js";

/** Format identity for typed descriptor recovery failures. */
export const PROTOBUF_DESCRIPTORS_FORMAT = "managed-protobuf-descriptors";

/** The decoded descriptor bytes one call may retain, with the set built from them. */
export const PROTOBUF_DESCRIPTOR_BUDGET = {
  minimum: 1,
  maximum: 256 * 1024 * 1024,
  default_value: 64 * 1024 * 1024,
} as const;

/** How deeply one descriptor's messages may nest; protobuf-es decodes 100 by default. */
export const PROTOBUF_DESCRIPTOR_DEPTH = {
  minimum: 1,
  maximum: 1000,
  default_value: 100,
} as const;

/** The per-call control that stopped recovery, with the bounds the next call accepts. */
export const protobufDescriptorBudgetLimit = (
  effectiveValue: number,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter: "max_descriptor_bytes",
  effective_value: effectiveValue,
  unit: "bytes",
  ...PROTOBUF_DESCRIPTOR_BUDGET,
  applies_at: "next_call",
});

/** The nesting control that stopped recovery. */
export const protobufDescriptorDepthLimit = (
  effectiveValue: number,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter: "max_descriptor_depth",
  effective_value: effectiveValue,
  unit: "count",
  ...PROTOBUF_DESCRIPTOR_DEPTH,
  applies_at: "next_call",
});

export const recoverProtobufDescriptorsInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a managed PE assembly",
  ),
  ...managedInspectionBudgetShape,
  max_descriptor_bytes: z
    .int()
    .min(PROTOBUF_DESCRIPTOR_BUDGET.minimum)
    .max(PROTOBUF_DESCRIPTOR_BUDGET.maximum)
    .default(PROTOBUF_DESCRIPTOR_BUDGET.default_value)
    .describe(
      "Maximum decoded FileDescriptorProto bytes to retain across the assembly; exceeding it fails without partial success",
    ),
  max_descriptor_depth: z
    .int()
    .min(PROTOBUF_DESCRIPTOR_DEPTH.minimum)
    .max(PROTOBUF_DESCRIPTOR_DEPTH.maximum)
    .default(PROTOBUF_DESCRIPTOR_DEPTH.default_value)
    .describe(
      "Maximum message nesting within one descriptor; exceeding it fails without partial success",
    ),
});
export type RecoverProtobufDescriptorsInput = z.infer<
  typeof recoverProtobufDescriptorsInputSchema
>;

const count = z.int().nonnegative();

const methodSchema = z.strictObject({
  name: z.string(),
  input_type: z.string(),
  output_type: z.string(),
  client_streaming: z.boolean(),
  server_streaming: z.boolean(),
});

const descriptorSchema = z.strictObject({
  /** The type whose static constructor holds the descriptor. */
  type: z.string(),
  /** That static constructor's MethodDef token. */
  method_token: z.string(),
  /** `assembly` when recovered from the static constructor's literals; `well-known` when added from the bundled protobuf types. */
  source: z.enum(["assembly", "well-known"]),
  file: z.string(),
  package: z.string(),
  syntax: z.string(),
  dependencies: z.array(z.string()),
  message_types: z.array(z.string()),
  enum_types: z.array(z.string()),
  services: z.array(
    z.strictObject({ name: z.string(), methods: z.array(methodSchema) }),
  ),
  bytes: count,
  sha256: digestSchema,
});

export const protobufDescriptorsSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    bytes: count,
  }),
  descriptors: z.array(descriptorSchema),
  /**
   * A FileDescriptorSet of every recovered file, dependencies first, with
   * the well-known protobuf files they import; null when none was recovered.
   */
  descriptor_set: z
    .strictObject({
      bytes: count,
      sha256: digestSchema,
      base64: z.string(),
    })
    .nullable(),
  /** Imports neither recovered nor bundled; a registry built from the set lacks them. */
  missing_dependencies: z.array(z.string()),
  /** `FromBase64String` sites whose concatenated literals are not a FileDescriptorProto. */
  rejected: z.array(
    z.strictObject({
      type: z.string(),
      method_token: z.string(),
      reason: z.string(),
    }),
  ),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    static_constructors: count,
    decode_sites: count,
  }),
  limitations: z.array(z.string().min(1)),
});
export type ProtobufDescriptors = z.infer<typeof protobufDescriptorsSchema>;
export type RecoveredProtobufDescriptor = z.infer<typeof descriptorSchema>;
