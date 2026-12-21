import { z } from "zod";
import { analysisParameterLimitSchema } from "../analysisSettingDefinitions.js";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { localPathStringSchema } from "../localPath.js";

export const PERF_DATA_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const PERF_DATA_MAX_EVENTS = 20_000;
export const PERF_DATA_DEFAULT_MAX_IDENTIFIERS = 200_000;
export const PERF_DATA_MAX_IDENTIFIERS = 400_000;
export const PERF_DATA_OPERATION = "inspect_perf_data" as const;
export const PERF_DATA_PROVIDER = {
  id: "rea-perf-data",
  name: "REA offline Linux perf recording inventory",
  version: "1",
} as const;

export const perfDataArtifactSchema = z.strictObject({
  path: localPathStringSchema,
  sha256: digestSchema,
  bytes: z.int().nonnegative(),
});
export type PerfDataArtifact = z.output<typeof perfDataArtifactSchema>;

export const perfFileSectionSchema = z.union([
  z.strictObject({
    offset: z.int().nonnegative(),
    size: z.int().nonnegative(),
    within_file: z.literal(true),
  }),
  z.strictObject({
    offset: z.int().nonnegative().nullable(),
    size: z.int().nonnegative().nullable(),
    within_file: z.literal(false),
  }),
]);

export const perfEventSchema = z.strictObject({
  event_id: prefixedDigestSchema("perf_event"),
  ordinal: z.int().nonnegative(),
  type: z.int().nonnegative(),
  config: z.int().nonnegative().nullable(),
  sample_type: z.int().nonnegative().nullable(),
  read_format: z.int().nonnegative().nullable(),
  sample_period: z.int().nonnegative().nullable(),
  sample_freq: z.boolean().nullable(),
  attr_bytes: z.int().nonnegative(),
  ids_section: perfFileSectionSchema.nullable(),
  ids: z.array(z.int().nonnegative()),
  ids_truncated: z.boolean(),
  file_offset: z.int().nonnegative(),
});
export type PerfEvent = z.output<typeof perfEventSchema>;

export const perfDiagnosticSchema = z.strictObject({
  diagnostic_id: prefixedDigestSchema("perf_diagnostic"),
  ordinal: z.int().nullable(),
  code: z.enum([
    "not-a-perf-data-file",
    "truncated-header",
    "unsupported-header",
    "invalid-feature-section",
    "invalid-attribute-section",
    "attribute-section-overlap",
    "empty-attribute-section",
    "unsupported-attribute-size",
    "truncated-event-attribute",
    "invalid-ids-section",
    "identifier-inventory-truncated",
    "unsafe-identifier",
    "event-limit-reached",
    "header-attribute-overlap",
    "unsafe-attribute-size",
    "unsafe-attribute-value",
    "unsafe-section-extent",
    "invalid-data-section",
    "truncated-record",
    "invalid-record-size",
    "unsupported-record",
    "unknown-sample-layout",
  ]),
  message: z.string(),
  limit: analysisParameterLimitSchema.exactOptional(),
});

const decimalCount = z.string().regex(/^(?:0|[1-9][0-9]*)$/u);

const recordSummarySchema = z.strictObject({
  records: z.int().nonnegative(),
  samples: z.int().nonnegative(),
  samples_with_time: z.int().nonnegative(),
  min_time: decimalCount.nullable(),
  max_time: decimalCount.nullable(),
  lost_records: decimalCount,
  lost_samples: decimalCount,
  bytes_scanned: z.int().nonnegative(),
});

export const perfDataSchema = z.strictObject({
  recording_id: prefixedDigestSchema("perf_data"),
  format: z.literal("perf-data"),
  artifact: perfDataArtifactSchema,
  file_header: z.strictObject({
    magic: z.literal("PERFILE2").nullable(),
    byte_order: z.enum(["little-endian", "big-endian"]).nullable(),
    header_bytes: z.int().nonnegative().nullable(),
    attribute_bytes: z.int().nonnegative().nullable(),
    feature_bitmap: z.literal("present").or(z.literal("absent")).nullable(),
  }),
  attribute_section: perfFileSectionSchema,
  data_section: perfFileSectionSchema,
  events: z.array(perfEventSchema),
  record_summary: recordSummarySchema.nullable(),
  diagnostics: z.array(perfDiagnosticSchema),
  summary: z.strictObject({
    events: z.int().nonnegative(),
    identifiers: z.int().nonnegative(),
    identifiers_present: z.boolean(),
    diagnostics: z.int().nonnegative(),
  }),
  source_coverage: z.strictObject({
    scope: z.literal("header-event-attributes-and-record-counts"),
    status: z.enum(["complete-within-scope", "partial"]),
    features: z.literal("not-decoded"),
    sample_records: z.enum(["not-decoded", "counted", "partial"]),
    sample_attribution: z.literal("not-derived"),
    callchains: z.literal("not-decoded"),
    symbols: z.literal("not-resolved"),
    build_ids: z.literal("not-decoded"),
    network: z.literal("not-contacted"),
  }),
  limitations: z.array(z.string()),
});
export type PerfData = z.output<typeof perfDataSchema>;
