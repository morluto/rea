import { z } from "zod";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { localPathStringSchema } from "../localPath.js";

export const NETTRACE_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const NETTRACE_MAX_EVENTS = 20_000;
export const NETTRACE_MAX_EVENT_TYPES = 10_000;
export const NETTRACE_MAX_PROVIDERS = 1_000;
export const NETTRACE_MAX_LOSS_THREADS = 1_000;
export const NETTRACE_MAX_DIAGNOSTICS = 1_000;
export const NETTRACE_MAX_TRACKED = 100_000;
export const NETTRACE_MAX_NAME_CHARACTERS = 4 * 1024 * 1024;
export const NETTRACE_OPERATION = "inspect_nettrace" as const;
export const NETTRACE_PROVIDER = {
  id: "rea-nettrace",
  name: "REA offline .NET EventPipe trace inventory",
  version: "1",
} as const;

export const netTraceArtifactSchema = z.strictObject({
  path: localPathStringSchema,
  sha256: digestSchema,
  bytes: z.int().nonnegative(),
});
export type NetTraceArtifact = z.output<typeof netTraceArtifactSchema>;

const decimalSchema = z.string().regex(/^-?(0|[1-9][0-9]{0,19})$/u);
const countSchema = z.int().nonnegative();
const hexSchema = z.string().regex(/^0x[0-9a-f]+$/u);

const decodedExceptionSchema = z.strictObject({
  status: z.literal("decoded"),
  exception_type: z.string(),
  exception_message: z.string(),
  instruction_pointer: hexSchema,
  hresult: hexSchema,
  flags: countSchema,
  clr_instance_id: countSchema,
});

const exceptionPayloadSchema = z.discriminatedUnion("status", [
  decodedExceptionSchema,
  z.strictObject({
    status: z.enum(["truncated", "malformed", "unsupported-pointer-width"]),
  }),
  z.strictObject({
    status: z.literal("byte-budget-exceeded"),
    remaining_bytes: countSchema,
  }),
]);
export type NetTraceExceptionPayload = z.output<typeof exceptionPayloadSchema>;

const eventTimeSchema = z.strictObject({
  timestamp: decimalSchema,
  derived_utc: z.string().nullable(),
});

export const netTraceSchema = z.strictObject({
  trace_id: prefixedDigestSchema("nettrace"),
  format: z.literal("nettrace"),
  artifact: netTraceArtifactSchema,
  format_version: z
    .strictObject({ major: countSchema, minor: countSchema.nullable() })
    .nullable(),
  recording: z
    .strictObject({
      recorded_process_id: z.int(),
      pointer_bytes: z.int(),
      processors: z.int(),
      expected_cpu_sampling_rate: z.int(),
      sync_time_utc: z.string().nullable(),
      sync_timestamp: decimalSchema,
      timestamp_frequency_hz: decimalSchema,
    })
    .nullable(),
  time_range: z
    .strictObject({ earliest: eventTimeSchema, latest: eventTimeSchema })
    .nullable(),
  providers: z.array(
    z.strictObject({
      name: z.string(),
      event_types: countSchema,
      events: countSchema,
      sampled: z.boolean(),
    }),
  ),
  event_types: z.array(
    z.strictObject({
      metadata_id: countSchema,
      provider_name: z.string(),
      event_id: z.int(),
      event_name: z.string().nullable(),
      version: z.int(),
      level: z.int(),
      keywords: hexSchema,
      opcode: countSchema.nullable(),
      events: countSchema,
    }),
  ),
  events: z.array(
    z.strictObject({
      ordinal: countSchema,
      metadata_id: countSchema,
      timestamp: decimalSchema,
      thread_id: decimalSchema,
      capture_thread_id: decimalSchema,
      sequence_number: countSchema,
      stack_id: countSchema,
      payload_offset: countSchema,
      payload_bytes: countSchema,
      activity_id: z.string().optional(),
      related_activity_id: z.string().optional(),
      exception_payload: exceptionPayloadSchema.optional(),
    }),
  ),
  page: z.strictObject({
    offset: countSchema,
    limit: z.int().positive(),
    returned: countSchema,
    total: countSchema,
    next_offset: countSchema.nullable(),
  }),
  loss: z.strictObject({
    lost_events: countSchema,
    threads_with_loss: countSchema,
    threads: z.array(
      z.strictObject({
        capture_thread_id: decimalSchema,
        lost_events: countSchema,
      }),
    ),
  }),
  diagnostics: z.array(
    z.strictObject({
      offset: countSchema.nullable(),
      code: z.enum([
        "not-a-nettrace-file",
        "unsupported-version",
        "truncated-stream",
        "malformed-stream",
        "malformed-block",
        "unsupported-block",
        "trailing-bytes",
        "unknown-metadata",
        "conflicting-metadata",
        "unreadable-metadata-fields",
        "sequence-start-gap",
        "sequence-reset",
        "tracking-limit-reached",
        "listing-limit-reached",
        "diagnostic-limit-reached",
        "event-limit-reached",
      ]),
      message: z.string(),
    }),
  ),
  summary: z.strictObject({
    events: countSchema,
    event_types: countSchema,
    providers: countSchema,
    unknown_metadata_events: countSchema,
    event_blocks: countSchema,
    metadata_blocks: countSchema,
    stack_blocks: countSchema,
    sequence_point_blocks: countSchema,
    diagnostics: countSchema,
  }),
  source_coverage: z.strictObject({
    scope: z.literal("event-headers"),
    status: z.enum(["complete-within-scope", "partial", "not-decoded"]),
    examined_bytes: countSchema,
    payloads: z.union([
      z.literal("not-decoded"),
      z.strictObject({
        scope: z.literal("runtime-exceptions-on-page"),
        decoded: countSchema,
        unavailable: countSchema,
        max_exception_payload_bytes: z.int().positive(),
      }),
    ]),
    stacks: z.literal("not-resolved"),
    live_process: z.literal("not-contacted"),
  }),
  limitations: z.array(z.string()),
});
export type NetTrace = z.output<typeof netTraceSchema>;
