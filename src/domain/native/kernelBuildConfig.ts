import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { coverageStatusSchema } from "../coverage.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";

const uint = z.number().int().min(0).max(0xffffffff);

export const MAX_INSPECT_KERNEL_BUILD_CONFIG_FILE_BYTES = 536870912;
export const MAX_INSPECT_KERNEL_BUILD_CONFIG_ENTRIES = 65536;
export const MAX_INSPECT_KERNEL_BUILD_CONFIG_CONFIG_BYTES = 33554432;
export const MAX_INSPECT_KERNEL_BUILD_CONFIG_PAYLOAD_BYTES = 536870912;
export const MAX_INSPECT_KERNEL_BUILD_CONFIG_PAGE = 4096;

export const KERNEL_BUILD_CONFIG_CODECS = [
  "gzip",
  "xz",
  "lz4",
  "lzma",
  "zstd",
  "bzip2",
  "lzo",
] as const;

export const KERNEL_BUILD_CONFIG_VALUE_KINDS = [
  "y",
  "m",
  "string",
  "number",
  "empty",
  "not_set",
] as const;

export const KERNEL_BUILD_CONFIG_MALFORMED_REASONS = [
  "config_gzip_invalid",
  "config_text_invalid",
] as const;

export const KERNEL_BUILD_CONFIG_REASONS = [
  ...KERNEL_BUILD_CONFIG_MALFORMED_REASONS,
  "config_gzip_truncated",
  "config_search_exhausted",
  "payload_truncated",
  "payload_gzip_invalid",
  "payload_codec_unsupported",
  "unrecognized_payload_codec",
  "setup_header_payload_unavailable",
] as const;

const range = z.strictObject({
  space: z.enum(["file", "inflated_payload"]),
  offset: uint,
  bytes: uint,
});

export const KERNEL_BUILD_CONFIG_NUMBER =
  /^(?:-(?:0|[1-9][0-9]*)|(?:0[xX])?[0-9A-Fa-f]+)$/u;
export const KERNEL_BUILD_CONFIG_MARKER_BYTES = 8;

const entrySchema = z.strictObject({
  name: z.string().regex(/^CONFIG_[A-Za-z0-9_]+$/u),
  kind: z.enum(KERNEL_BUILD_CONFIG_VALUE_KINDS),
  value: z.string().nullable(),
  trust: z.literal("target-derived-untrusted"),
});

const bannerSchema = z.strictObject({
  status: z.enum(["present", "absent", "unknown"]),
  text: z.string().nullable(),
  version: z.string().nullable(),
  builder: z.string().nullable(),
  compiler: z.string().nullable(),
  location: range.nullable(),
  trust: z.literal("target-derived-untrusted"),
});

const payloadSchema = z.strictObject({
  container: z.enum(["file", "bzimage"]),
  codec: z.enum(KERNEL_BUILD_CONFIG_CODECS).nullable(),
  status: z.enum([
    "uncompressed",
    "inflated",
    "unsupported",
    "truncated",
    "malformed",
    "unavailable",
  ]),
  offset: uint.nullable(),
  bytes: uint.nullable(),
  inflated_bytes: uint.nullable(),
});

export const KERNEL_BUILD_CONFIG_BUDGETS = {
  max_file_bytes: {
    minimum: 64,
    maximum: MAX_INSPECT_KERNEL_BUILD_CONFIG_FILE_BYTES,
    default_value: 67108864,
    unit: "bytes",
  },
  max_entries: {
    minimum: 1,
    maximum: MAX_INSPECT_KERNEL_BUILD_CONFIG_ENTRIES,
    default_value: 16384,
    unit: "count",
  },
  max_config_bytes: {
    minimum: 64,
    maximum: MAX_INSPECT_KERNEL_BUILD_CONFIG_CONFIG_BYTES,
    default_value: 4194304,
    unit: "bytes",
  },
  max_payload_bytes: {
    minimum: 64,
    maximum: MAX_INSPECT_KERNEL_BUILD_CONFIG_PAYLOAD_BYTES,
    default_value: 134217728,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;
export type KernelBuildConfigBudget = keyof typeof KERNEL_BUILD_CONFIG_BUDGETS;

export const kernelBuildConfigBudgetLimit = (
  parameter: KernelBuildConfigBudget,
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    parameter,
    KERNEL_BUILD_CONFIG_BUDGETS[parameter],
    effectiveValue,
  );

export const inspectKernelBuildConfigInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a vmlinux ELF, raw arm64 Image, x86 bzImage/zImage, or configs.ko module",
  ),
  max_file_bytes: parameterBudgetSchema(
    KERNEL_BUILD_CONFIG_BUDGETS.max_file_bytes,
  ).describe("Maximum stable artifact bytes to read (default 64 MiB)"),
  max_entries: parameterBudgetSchema(
    KERNEL_BUILD_CONFIG_BUDGETS.max_entries,
  ).describe(
    "Maximum CONFIG_* options to examine; exceeding the budget fails without partial success",
  ),
  max_config_bytes: parameterBudgetSchema(
    KERNEL_BUILD_CONFIG_BUDGETS.max_config_bytes,
  ).describe("Maximum inflated bytes of one IKCFG gzip member (default 4 MiB)"),
  max_payload_bytes: parameterBudgetSchema(
    KERNEL_BUILD_CONFIG_BUDGETS.max_payload_bytes,
  ).describe(
    "Maximum inflated bytes of a bzImage gzip payload (default 128 MiB)",
  ),
  offset: z
    .number()
    .int()
    .min(0)
    .max(MAX_INSPECT_KERNEL_BUILD_CONFIG_ENTRIES)
    .default(0)
    .describe("Number of matching CONFIG_* options to skip"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_INSPECT_KERNEL_BUILD_CONFIG_PAGE)
    .default(256)
    .describe("Maximum CONFIG_* options to return in this page"),
  name: z
    .string()
    .regex(/^CONFIG_[A-Za-z0-9_]+$/u)
    .optional()
    .describe(
      "Exact CONFIG_* name to return. Omitted returns every option in the page",
    ),
});

export const kernelBuildConfigSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format: z.enum(["elf", "file"]),
  payload: payloadSchema,
  next_probe: z
    .strictObject({
      operation: z
        .literal("external_decompression")
        .describe(
          "External decompression with a codec utility, not a REA tool",
        ),
      rationale: z.string().min(1),
    })
    .nullable(),
  banner: bannerSchema,
  config: z.strictObject({
    status: z.enum([
      "present",
      "absent",
      "malformed",
      "incomplete",
      "unsupported",
    ]),
    reason: z.enum(KERNEL_BUILD_CONFIG_REASONS).nullable(),
    marker: range.nullable(),
    end_marker: range.nullable(),
    gzip: range.nullable(),
    sha256: digestSchema.nullable(),
    option_count: uint,
    matched_count: uint,
    offset: uint,
    limit: uint,
    name: z
      .string()
      .regex(/^CONFIG_[A-Za-z0-9_]+$/u)
      .nullable(),
    entries: z.array(entrySchema),
  }),
  coverage: z.strictObject({
    status: z.enum([...coverageStatusSchema.options, "unsupported"]),
    examined_bytes: uint,
    examined_entries: uint,
  }),
  limitations: z.array(z.string()),
});

export type KernelBuildConfig = z.infer<typeof kernelBuildConfigSchema>;
export type InspectKernelBuildConfigInput = z.infer<
  typeof inspectKernelBuildConfigInputSchema
>;
export type KernelBuildConfigEntry =
  KernelBuildConfig["config"]["entries"][number];
