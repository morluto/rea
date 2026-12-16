import { z } from "zod";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { localPathStringSchema } from "../localPath.js";

export const EVTX_ARCHIVE_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const EVTX_ARCHIVE_MAX_RECORDS = 20_000;
export const EVTX_ARCHIVE_CHUNK_BYTES = 65_536;
export const EVTX_ARCHIVE_MAX_DIAGNOSTICS = 10_000;
export const EVTX_ARCHIVE_OPERATION = "inspect_evtx_archive" as const;
export const EVTX_ARCHIVE_PROVIDER = {
  id: "rea-evtx-archive",
  name: "REA offline Windows event log inventory",
  version: "1",
} as const;

export const evtxArchiveArtifactSchema = z.strictObject({
  path: localPathStringSchema,
  sha256: digestSchema,
  bytes: z.int().nonnegative(),
});
export type EvtxArchiveArtifact = z.output<typeof evtxArchiveArtifactSchema>;

const recordIdSchema = z.string().regex(/^(0|[1-9][0-9]{0,19})$/u);

export const evtxEventSchema = z.strictObject({
  event_id: prefixedDigestSchema("evtx_event"),
  ordinal: z.int().nonnegative(),
  chunk_number: z.int().nonnegative(),
  chunk_offset: z.int().nonnegative(),
  event_record_id: recordIdSchema,
  header_timestamp: z.string().nullable(),
  header_timestamp_ms: z.int().nullable(),
  record_bytes: z.int().nonnegative(),
});
export type EvtxEvent = z.output<typeof evtxEventSchema>;

export const evtxDiagnosticSchema = z.strictObject({
  diagnostic_id: prefixedDigestSchema("evtx_diagnostic"),
  chunk_number: z.int().nullable(),
  ordinal: z.int().nullable(),
  code: z.enum([
    "not-an-evtx-file",
    "invalid-header",
    "file-header-checksum-mismatch",
    "file-header-dirty",
    "chunk-number-mismatch",
    "next-record-id-mismatch",
    "invalid-chunk",
    "chunk-checksum-mismatch",
    "first-record-id-mismatch",
    "last-record-id-mismatch",
    "chunk-count-mismatch",
    "record-limit-reached",
    "diagnostic-limit-reached",
    "truncated-record",
  ]),
  message: z.string(),
});

export const evtxArchiveSchema = z.strictObject({
  archive_id: prefixedDigestSchema("evtx_archive"),
  format: z.literal("evtx"),
  artifact: evtxArchiveArtifactSchema,
  file_version: z.strictObject({
    major: z.int().nonnegative(),
    minor: z.int().nonnegative(),
    header_block_bytes: z.int().nonnegative(),
    chunk_count: z.int().nonnegative(),
    physical_chunk_count: z.int().nonnegative(),
  }),
  chunks: z.array(
    z.strictObject({
      chunk_number: z.int().nonnegative(),
      ordinal: z.int().nonnegative(),
      bytes: z.int().nonnegative(),
      first_event_record_id: recordIdSchema.nullable(),
      last_event_record_id: recordIdSchema.nullable(),
      first_timestamp_ms: z.int().nullable(),
      last_timestamp_ms: z.int().nullable(),
      events: z.int().nonnegative(),
      checksum: z.enum(["matched", "mismatched", "not-checked"]),
    }),
  ),
  events: z.array(evtxEventSchema),
  page: z.strictObject({
    offset: z.int().nonnegative(),
    limit: z.int().positive(),
    returned: z.int().nonnegative(),
    total: z.int().nonnegative(),
    next_offset: z.int().nonnegative().nullable(),
  }),
  diagnostics: z.array(evtxDiagnosticSchema),
  /** `events` matches `page.total`, not the listed `page.returned`. */
  summary: z.strictObject({
    chunks: z.int().nonnegative(),
    events: z.int().nonnegative(),
    diagnostics: z.int().nonnegative(),
  }),
  source_coverage: z.strictObject({
    scope: z.literal("record-headers"),
    status: z.enum(["complete-within-scope", "partial"]),
    event_xml: z.literal("not-decoded"),
    typed_payload_values: z.literal("not-decoded"),
    templates: z.literal("not-resolved"),
    record_checksums: z.literal("not-verified"),
    network: z.literal("not-contacted"),
  }),
  limitations: z.array(z.string()),
});
export type EvtxArchive = z.output<typeof evtxArchiveSchema>;
