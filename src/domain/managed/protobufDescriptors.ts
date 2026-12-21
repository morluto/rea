import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { coverageStatusSchema } from "../coverage.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { parameterBudgetLimit } from "../parameterBudget.js";
import { managedInspectionBudgetShape } from "./managedInspectionLimits.js";

export const PROTOBUF_DESCRIPTORS_FORMAT = "managed-protobuf-descriptors";

export const PROTOBUF_DESCRIPTOR_BUDGET = {
  minimum: 1,
  maximum: 256 * 1024 * 1024,
  default_value: 64 * 1024 * 1024,
} as const;

export const PROTOBUF_DESCRIPTOR_DEPTH = {
  minimum: 1,
  maximum: 1000,
  default_value: 100,
} as const;

export const protobufDescriptorBudgetLimit = (
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    "max_descriptor_bytes",
    { ...PROTOBUF_DESCRIPTOR_BUDGET, unit: "bytes" },
    effectiveValue,
  );

export const protobufDescriptorDepthLimit = (
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    "max_descriptor_depth",
    { ...PROTOBUF_DESCRIPTOR_DEPTH, unit: "count" },
    effectiveValue,
  );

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
  type: z.string(),
  method_token: z.string(),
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
  artifact: artifactReportSourceSchema(count),
  descriptors: z.array(descriptorSchema),
  descriptor_set: z
    .strictObject({
      bytes: count,
      sha256: digestSchema,
      base64: z.string(),
    })
    .nullable(),
  missing_dependencies: z.array(z.string()),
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
