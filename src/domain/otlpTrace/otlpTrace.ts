import { z } from "zod";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { localPathStringSchema } from "../localPath.js";
import { jsonValueSchema } from "../jsonValue.js";

export const OTLP_TRACE_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const OTLP_TRACE_DEFAULT_SPANS = 50_000;
export const OTLP_TRACE_MAX_SPANS = 100_000;

export const OTLP_TRACE_MAX_DIAGNOSTICS = 1_000;

export const OTLP_TRACE_DEFAULT_ATTRIBUTES = 128;
export const OTLP_TRACE_MAX_ATTRIBUTES = 512;
export const OTLP_TRACE_OPERATION = "inspect_otlp_trace" as const;
export const OTLP_TRACE_PROVIDER = {
  id: "rea-otlp-trace",
  name: "REA offline OTLP trace inventory",
  version: "1",
} as const;

export const otlpTraceArtifactSchema = z.strictObject({
  path: localPathStringSchema,
  sha256: digestSchema,
  bytes: z.int().nonnegative(),
});
export type OtlpTraceArtifact = z.output<typeof otlpTraceArtifactSchema>;

export const otlpAttributeSchema = z.strictObject({
  key: z.string().nullable(),
  value_kind: z.enum([
    "string",
    "bool",
    "int",
    "double",
    "bytes",
    "array",
    "key-value-list",
    "empty",
  ]),
  string_value: z.string().nullable().optional(),
  string_value_raw: jsonValueSchema.nullable().optional(),
  bool_value: z.boolean().nullable().optional(),
  bool_value_raw: jsonValueSchema.nullable().optional(),
  int_value: z.string().nullable().optional(),
  int_value_raw: jsonValueSchema.nullable().optional(),
  double_value: z.number().finite().nullable().optional(),
  double_value_raw: jsonValueSchema.nullable().optional(),
  bytes_length: z.int().nonnegative().nullable().optional(),
  bytes_base64: z.string().nullable().optional(),
  bytes_value_raw: jsonValueSchema.nullable().optional(),
  element_count: z.int().nonnegative().nullable().optional(),
});

export const otlpSpanSchema = z.strictObject({
  span_id: z.string(),
  trace_id: z.string(),
  parent_span_id: z.string().nullable(),
  parent_span_id_state: z.enum(["absent", "valid", "invalid"]),
  parent_span_id_raw: jsonValueSchema.nullable(),
  name: z.string(),
  kind: z.enum([
    "unspecified",
    "internal",
    "server",
    "client",
    "producer",
    "consumer",
    "unknown-kind",
  ]),
  start_time_unix_nano: z.string().nullable(),
  start_time_unix_nano_raw: jsonValueSchema.nullable(),
  end_time_unix_nano: z.string().nullable(),
  end_time_unix_nano_raw: jsonValueSchema.nullable(),
  duration_nano: z.string().nullable(),
  status_code: z.enum(["unset", "ok", "error", "unknown-code"]),
  status_message: z.string().nullable(),
  resource_index: z.int().nonnegative(),
  scope_index: z.int().nonnegative(),
  attributes: z.array(otlpAttributeSchema),
  attributes_omitted: z.int().positive().optional(),
  event_count: z.int().nonnegative(),
  dropped_events_count: z.int().nonnegative().optional(),
  link_count: z.int().nonnegative(),
  dropped_links_count: z.int().nonnegative().optional(),
  dropped_attributes_count: z.int().nonnegative().optional(),
  source_pointer: z.string(),
});
export type OtlpSpan = z.output<typeof otlpSpanSchema>;

export const otlpDiagnosticSchema = z.strictObject({
  diagnostic_id: prefixedDigestSchema("otlp_diagnostic"),
  source_pointer: z.string(),
  code: z.enum([
    "invalid-json",
    "unsupported-envelope",
    "invalid-record",
    "duplicate-span-id",
    "missing-parent",
    "self-parent",
    "cycle",
    "invalid-time-interval",
    "span-limit-exceeded",
    "attribute-limit-exceeded",
  ]),
  message: z.string(),
});

export const otlpResourceSchema = z.strictObject({
  source_pointer: z.string(),
  service_name: z.string().nullable(),
  dropped_attributes_count: z.int().nonnegative().optional(),
  attributes: z.array(otlpAttributeSchema),
  attributes_omitted: z.int().positive().optional(),
});
export type OtlpResource = z.output<typeof otlpResourceSchema>;

export const otlpScopeSchema = z.strictObject({
  source_pointer: z.string(),
  resource_index: z.int().nonnegative(),
  name: z.string().nullable(),
  name_raw: jsonValueSchema.nullable(),
  version: z.string().nullable(),
  version_raw: jsonValueSchema.nullable(),
});
export type OtlpScope = z.output<typeof otlpScopeSchema>;

export const otlpTraceSchema = z.strictObject({
  trace_import_id: prefixedDigestSchema("otlp_trace"),
  format: z.literal("otlp-json"),
  artifact: otlpTraceArtifactSchema,
  resources: z.array(otlpResourceSchema),
  scopes: z.array(otlpScopeSchema),
  spans: z.array(otlpSpanSchema),
  orphan_span_ids: z.array(z.string()),
  roots: z.array(z.string()),
  diagnostics: z.array(otlpDiagnosticSchema),
  summary: z.strictObject({
    spans: z.int().nonnegative(),
    roots: z.int().nonnegative(),
    orphans: z.int().nonnegative(),
    error_status: z.int().nonnegative(),
    with_parent: z.int().nonnegative(),
    distinct_traces: z.int().nonnegative(),
    distinct_services: z.int().nonnegative(),
    diagnostics: z.int().nonnegative(),
  }),
  inventory_limits: z.strictObject({
    max_spans: z.int().positive(),
    max_attributes: z.int().positive(),
  }),
  source_coverage: z.strictObject({
    scope: z.literal("single-caller-supplied-export"),
    encoding: z.literal("otlp-json"),
    protobuf_encodings: z.literal("not-supported"),
    recording_completeness: z.literal("unknown"),
    live_collector: z.literal("not-contacted"),
    clock_skew: z.literal("not-corrected"),
  }),
  limitations: z.array(z.string()),
});
export type OtlpTrace = z.output<typeof otlpTraceSchema>;
export type OtlpDiagnostic = z.output<typeof otlpDiagnosticSchema>;
