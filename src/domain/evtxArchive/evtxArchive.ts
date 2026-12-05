import { z } from "zod";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { localPathStringSchema } from "../localPath.js";

/** Resource allowances, not EVTX format limits. */
export const EVTX_ARCHIVE_MAX_FILE_BYTES = 64 * 1024 * 1024;
/**
 * Records listed per page. It bounds retained Evidence, about 240 bytes of JSON
 * per record, while `offset` reaches every record the walk counts.
 */
export const EVTX_ARCHIVE_MAX_RECORDS = 20_000;
export const EVTX_ARCHIVE_CHUNK_BYTES = 65_536;
/**
 * Diagnostics are per-event growth that `max_records` does not bound: one
 * malformed chunk may carry thousands of undecodable records. Past this count
 * the remaining failures are summarised rather than each allocated a diagnostic.
 */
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

/**
 * One record: its 24-byte header, plus the fields its embedded XML states.
 * Every XML field stays null when the document omits it or cannot be read, and
 * `xml_problem` names why; nothing is inferred from the record number.
 */
const recordIdSchema = z.string().regex(/^(0|[1-9][0-9]{0,19})$/u);

/**
 * A numeric XML field as the document writes it. Providers have emitted text
 * here (a leading zero, a word), so this must not reject a value the reader
 * preserves; callers compare it as text.
 */
const decimalTextSchema = z.string();

export const evtxEventSchema = z.strictObject({
  event_id: prefixedDigestSchema("evtx_event"),
  ordinal: z.int().nonnegative(),
  /** Chunk position the record was found in; the chunk's stated number may differ. */
  chunk_number: z.int().nonnegative(),
  /** Byte offset of the record inside its 64 KiB chunk. */
  chunk_offset: z.int().nonnegative(),
  /** Unsigned 64-bit record identifier as decimal text; repeated across wrapped logs. */
  event_record_id: recordIdSchema,
  /** Header FILETIME as UTC with its full 100-nanosecond precision. */
  header_timestamp: z.string().nullable(),
  header_timestamp_ms: z.int().nullable(),
  /** Bytes the record occupies, as its header states. */
  record_bytes: z.int().nonnegative(),
  /**
   * Everything below is from the record's embedded event XML, not its header.
   * Each is absent on a report saved before the reader decoded XML; absent is
   * unknown, distinct from the null a read document uses for an omitted field.
   */
  channel: z.string().nullable().optional(),
  provider_name: z.string().nullable().optional(),
  provider_guid: z.string().nullable().optional(),
  /** `EventID`; null when absent, and text when the log states non-decimal text. */
  xml_event_id: decimalTextSchema.nullable().optional(),
  version: decimalTextSchema.nullable().optional(),
  level: decimalTextSchema.nullable().optional(),
  task: decimalTextSchema.nullable().optional(),
  opcode: decimalTextSchema.nullable().optional(),
  keywords: z.string().nullable().optional(),
  /** `TimeCreated/@SystemTime`, as written, with its fractional precision. */
  event_timestamp: z.string().nullable().optional(),
  computer: z.string().nullable().optional(),
  /** `EventRecordID` the XML states; it may disagree with the header's. */
  xml_record_id: decimalTextSchema.nullable().optional(),
  activity_id: z.string().nullable().optional(),
  related_activity_id: z.string().nullable().optional(),
  process_id: decimalTextSchema.nullable().optional(),
  thread_id: decimalTextSchema.nullable().optional(),
  /** `Security/@UserID`, as written, when present. Absent on reports saved before it was read. */
  user_id: z.string().nullable().optional(),
  /** `UserData`'s child element local name; its fields are not decoded. */
  user_data_element: z.string().nullable().optional(),
  /** `EventData` values in document order, with their `Name` where one is set. */
  data: z
    .array(
      z.strictObject({
        name: z.string().nullable(),
        value: z.string().nullable(),
      }),
    )
    .optional(),
  /** Why this record's XML is absent from the fields above; null when decoded. */
  xml_problem: z
    .enum([
      "not-utf8",
      "binary-xml",
      "empty",
      "not-well-formed",
      "element-depth-limit",
      "node-limit",
      "doctype-refused",
      "missing-event-element",
      "missing-system-element",
      "repeated-system-element",
    ])
    // Reports saved before the reader decoded XML carried neither this field nor
    // the XML facts above; absent is unknown, not a decoded document.
    .nullable()
    .optional(),
  /**
   * The node ceiling and the count that reached it, when `xml_problem` is
   * `node-limit`. The ceiling is a fixed resource policy, so it names no
   * control that would raise it; it is the measured limit that stopped the read.
   */
  xml_node_limit: z
    .strictObject({
      maximum: z.int().positive(),
      required: z.int().positive(),
    })
    .nullable()
    .optional(),
});
export type EvtxEvent = z.output<typeof evtxEventSchema>;

export const evtxDiagnosticSchema = z.strictObject({
  diagnostic_id: prefixedDigestSchema("evtx_diagnostic"),
  /** Chunk sequence number that produced this diagnostic; null for file-wide facts. */
  chunk_number: z.int().nullable(),
  /** Ordinal of the event that produced this diagnostic; null for chunk-wide facts. */
  ordinal: z.int().nullable(),
  code: z.enum([
    "not-an-evtx-file",
    "invalid-header",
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
    /** Count declared by the file header, not inferred from its length. */
    chunk_count: z.int().nonnegative(),
    /** Complete chunk-sized slots physically present after the header. */
    physical_chunk_count: z.int().nonnegative(),
  }),
  chunks: z.array(
    z.strictObject({
      chunk_number: z.int().nonnegative(),
      ordinal: z.int().nonnegative(),
      /** Bytes this chunk occupies in the file; a short final chunk stays short. */
      bytes: z.int().nonnegative(),
      first_event_record_id: recordIdSchema.nullable(),
      last_event_record_id: recordIdSchema.nullable(),
      // A log captured by a clock set before 1970 yields negative Unix
      // milliseconds, which these derived fields preserve.
      first_timestamp_ms: z.int().nullable(),
      last_timestamp_ms: z.int().nullable(),
      events: z.int().nonnegative(),
      /** Header checksum matched, mismatched, or was not checked. */
      checksum: z.enum(["matched", "mismatched", "not-checked"]),
    }),
  ),
  events: z.array(evtxEventSchema),
  /**
   * The listed window of record ordinals. `total` counts every record the walk
   * examined; repeat with `offset` set to `next_offset` for the next records.
   */
  page: z.strictObject({
    offset: z.int().nonnegative(),
    limit: z.int().positive(),
    returned: z.int().nonnegative(),
    total: z.int().nonnegative(),
    next_offset: z.int().nonnegative().nullable(),
  }),
  diagnostics: z.array(evtxDiagnosticSchema),
  summary: z.strictObject({
    chunks: z.int().nonnegative(),
    events: z.int().nonnegative(),
    /** Listed records whose embedded XML could not be decoded. */
    events_without_xml: z.int().nonnegative(),
    diagnostics: z.int().nonnegative(),
  }),
  /** What this inventory did and did not examine, stated rather than implied. */
  source_coverage: z.strictObject({
    scope: z.literal("record-headers"),
    status: z.enum(["complete-within-scope", "partial"]),
    /**
     * `decoded` when every listed record's XML was read and `partial` when some
     * were not. Reports saved before the reader decoded XML state `not-decoded`.
     */
    event_xml: z.enum(["decoded", "partial", "not-decoded"]),
    /**
     * `decoded` once an `EventData` value actually carries text: every string
     * here is the document's own text. `not-decoded` while the list is empty.
     */
    typed_payload_values: z.enum(["decoded", "not-decoded"]),
    templates: z.literal("not-resolved"),
    record_checksums: z.literal("not-verified"),
    network: z.literal("not-contacted"),
    /**
     * Whether the node projection ceiling refused any listed record, so a
     * partial `event_xml` names the ceiling as its cause. It reports the fixed
     * policy, which no setting raises; the per-record `xml_node_limit` carries
     * the ceiling and the count that reached it.
     */
    xml_projection_limit: z.enum([
      "not-reached",
      "refused-some-records",
      "refused-every-undecoded-record",
    ]),
  }),
  limitations: z.array(z.string()),
});
export type EvtxArchive = z.output<typeof evtxArchiveSchema>;
