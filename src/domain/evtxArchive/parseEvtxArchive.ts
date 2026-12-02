import { hasEvtxHeader } from "./evtxArchiveFormat.js";
import { readEvtxEventXml } from "./eventXml.js";
import { BinaryReader } from "../binaryContainer.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { ok, type Result } from "../result.js";
import {
  EVTX_ARCHIVE_CHUNK_BYTES,
  EVTX_ARCHIVE_MAX_DIAGNOSTICS,
  type EvtxArchive,
  type EvtxArchiveArtifact,
  type EvtxEvent,
} from "./evtxArchive.js";

/** Every EVTX file and chunk starts with an 8-byte signature. */
const CHUNK_MAGIC = "ElfChnk\u0000";

const EMPTY_CHUNK_SLOT = Buffer.alloc(EVTX_ARCHIVE_CHUNK_BYTES);
const FILE_HEADER_BYTES = 128;
const CHUNK_HEADER_BYTES = 512;
const RECORD_HEADER_BYTES = 24;
const RECORD_MIN_BYTES = RECORD_HEADER_BYTES + 4;
const RECORD_MAGIC = 0x00002a2a;
/** `SystemTime` counts 100 ns ticks from 1601-01-01, as NTFS does. */
const WINDOWS_EPOCH_OFFSET_MS = 11_644_473_600_000;

type Diagnostic = Omit<EvtxArchive["diagnostics"][number], "diagnostic_id">;

interface DecodeState {
  readonly artifactDigest: string;
  readonly events: EvtxEvent[];
  readonly diagnostics: Diagnostic[];
  /** File-wide ordinal of the first record this page lists. */
  readonly offset: number;
  readonly maxRecords: number;
  /** Records walked so far across the whole file, listed or not. */
  records: number;
  /** Listed records whose embedded XML reached the node projection ceiling. */
  nodeLimitRefused: number;
  diagnosticsSuppressed: boolean;
}

const digest = (prefix: string, ...parts: (string | number)[]) =>
  `${prefix}_${sha256Hex(parts.join("\u0000"))}`;

/** One reader per buffer: every field read in a chunk reuses it. */
const readers = new WeakMap<Buffer, BinaryReader>();

const reader = (bytes: Buffer): BinaryReader => {
  const cached = readers.get(bytes);
  if (cached !== undefined) return cached;
  const created = new BinaryReader(bytes, true, "evtx");
  readers.set(bytes, created);
  return created;
};

const readRecordId = (reading: BinaryReader, offset: number): string =>
  reading.word(offset, 64).toString();

const timestamp = (bytes: Buffer, offset: number) => {
  const ticks = reader(bytes).word(offset, 64);
  if (ticks === 0n) return { milliseconds: null, iso: null };
  const milliseconds = Number(ticks / 10_000n) - WINDOWS_EPOCH_OFFSET_MS;
  const fraction = (ticks % 10_000_000n).toString().padStart(7, "0");
  return {
    milliseconds,
    iso: new Date(milliseconds)
      .toISOString()
      .replace(/\.\d{3}Z$/u, `.${fraction}Z`),
  };
};

/** CRC32 (IEEE 802.3), the checksum EVTX uses for chunk headers. */
const crc32 = (bytes: Buffer): number => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1)
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
};

/**
 * EVTX stores the checksum as CRC32 over the 512-byte chunk header, skipping
 * bytes `0x78..0x7f`, including the stored checksum at `0x7c`.
 */
const chunkChecksumMatches = (
  chunk: Buffer,
  reading: BinaryReader,
): boolean => {
  const signed = Buffer.concat([
    chunk.subarray(0, 0x78),
    chunk.subarray(0x80, CHUNK_HEADER_BYTES),
  ]);
  return crc32(signed) >>> 0 === reading.u32(0x7c);
};

const diagnose = (
  state: DecodeState,
  chunkNumber: number | null,
  ordinal: number | null,
  code: Diagnostic["code"],
  message: string,
): void => {
  if (state.diagnostics.length >= EVTX_ARCHIVE_MAX_DIAGNOSTICS) {
    state.diagnosticsSuppressed = true;
    return;
  }
  state.diagnostics.push({ chunk_number: chunkNumber, ordinal, code, message });
};

interface ChunkInventory {
  readonly chunk_number: number;
  readonly ordinal: number;
  readonly bytes: number;
  readonly events: number;
  readonly first_event_record_id: string | null;
  readonly last_event_record_id: string | null;
  readonly first_timestamp_ms: number | null;
  readonly last_timestamp_ms: number | null;
  readonly checksum: "matched" | "mismatched";
  /** True when a damaged record ended the walk before the chunk's last one. */
  readonly damaged: boolean;
  /** Listed events in this chunk whose embedded XML could not be decoded. */
  readonly withoutXml: number;
  /** Listed events in this chunk whose XML reached the node projection ceiling. */
  readonly nodeLimitRefused: number;
}

/**
 * Walks one chunk's record list. A chunk whose record region has been consumed
 * still reports the events it produced: the unread tail is not an error, and a
 * log that wrapped leaves stale bytes after the last record.
 */
const readChunk = (
  chunk: Buffer,
  chunkNumber: number,
  ordinal: number,
  state: DecodeState,
): ChunkInventory => {
  let cursor = CHUNK_HEADER_BYTES;
  let first: string | null = null;
  let last: string | null = null;
  let firstTs: number | null = null;
  let lastTs: number | null = null;
  let events = 0;
  let damaged = false;
  let withoutXml = 0;
  let nodeLimitRefused = 0;
  const startOrdinal = state.records;
  let lastCursor = 0;
  // 0x30 is the chunk's free-space offset: bytes from there to the end are
  // unused. A wrapped log discards records without zeroing them, so stale
  // bytes that still parse as a record header would otherwise be inventoried
  // as live events. An invalid offset cannot establish which bytes are live.
  const reading = reader(chunk);
  const freeSpaceOffset = reading.u32(0x30);
  const validOffset =
    freeSpaceOffset >= CHUNK_HEADER_BYTES && freeSpaceOffset <= chunk.length;
  if (!validOffset)
    diagnose(
      state,
      chunkNumber,
      startOrdinal,
      "invalid-chunk",
      `Invalid free-space offset ${freeSpaceOffset}; the record region is unknown.`,
    );
  const recordLimit = validOffset ? freeSpaceOffset : CHUNK_HEADER_BYTES;
  const lastRecordOffset = reading.u32(0x2c);
  const empty =
    lastRecordOffset === 0 &&
    chunk.subarray(CHUNK_HEADER_BYTES, recordLimit).every((byte) => byte === 0);
  const validLast =
    lastRecordOffset >= CHUNK_HEADER_BYTES &&
    lastRecordOffset + RECORD_HEADER_BYTES <= recordLimit;
  if (validOffset && !empty && !validLast)
    diagnose(
      state,
      chunkNumber,
      startOrdinal,
      "invalid-chunk",
      `Invalid last-record offset ${lastRecordOffset}; the record region is unknown.`,
    );
  while (validLast && cursor <= lastRecordOffset) {
    if (
      cursor + RECORD_HEADER_BYTES > recordLimit ||
      reading.u32(cursor) !== RECORD_MAGIC
    ) {
      diagnose(
        state,
        chunkNumber,
        startOrdinal + events,
        "truncated-record",
        `Unexpected bytes at byte ${cursor} before the chunk's free space.`,
      );
      damaged = true;
      break;
    }
    const size = reading.u32(cursor + 4);
    if (
      size < RECORD_MIN_BYTES ||
      cursor + size > recordLimit ||
      (cursor < lastRecordOffset && cursor + size > lastRecordOffset)
    ) {
      diagnose(
        state,
        chunkNumber,
        startOrdinal + events,
        "truncated-record",
        `Record at byte ${cursor} declares ${size} bytes, inconsistent with the declared last-record or free-space offset.`,
      );
      damaged = true;
      break;
    }
    if (reading.u32(cursor + size - 4) !== size) {
      diagnose(
        state,
        chunkNumber,
        startOrdinal + events,
        "truncated-record",
        `Record at byte ${cursor} has a trailing size that disagrees with its ${size}-byte header extent.`,
      );
      damaged = true;
      break;
    }
    const recordId = readRecordId(reading, cursor + 8);
    const recordOrdinal = startOrdinal + events;
    // Every record is walked so chunk facts and the total cover the whole
    // file; only the selected page materialises its events. A record skipped
    // by the page still counts toward `events`, so chunk endpoints and the
    // total describe the file, not the window.
    if (
      recordOrdinal >= state.offset &&
      state.events.length < state.maxRecords
    ) {
      const written = timestamp(chunk, cursor + 16);
      // The record's payload follows its 24-byte header; the 4-byte size
      // trailer is not part of the XML. A record can also declare more bytes
      // than the chunk holds, in which case only the bytes that are there are
      // read.
      const xmlStart = cursor + RECORD_HEADER_BYTES;
      const xmlEnd = Math.min(cursor + size - 4, chunk.length);
      const xml =
        xmlEnd <= xmlStart
          ? { ok: false as const, problem: "empty" as const }
          : readEvtxEventXml(chunk.subarray(xmlStart, xmlEnd));
      if (!xml.ok) withoutXml += 1;
      const fields = xml.ok ? xml.value : EMPTY_XML;
      const problem = xml.ok ? null : xml.problem;
      if (problem !== null && typeof problem === "object")
        nodeLimitRefused += 1;
      state.events.push({
        event_id: digest(
          "evtx_event",
          state.artifactDigest,
          chunkNumber,
          cursor,
        ),
        ordinal: recordOrdinal,
        chunk_number: chunkNumber,
        chunk_offset: cursor,
        event_record_id: recordId,
        /** Header time; the XML's own `TimeCreated` is reported separately. */
        header_timestamp_ms: written.milliseconds,
        header_timestamp: written.iso,
        record_bytes: size,
        channel: fields.channel,
        provider_name: fields.provider_name,
        provider_guid: fields.provider_guid,
        xml_event_id: fields.event_id,
        version: fields.version,
        level: fields.level,
        task: fields.task,
        opcode: fields.opcode,
        keywords: fields.keywords,
        event_timestamp: fields.timestamp,
        computer: fields.computer,
        xml_record_id: fields.record_id,
        activity_id: fields.activity_id,
        related_activity_id: fields.related_activity_id,
        process_id: fields.process_id,
        thread_id: fields.thread_id,
        user_id: fields.user_id,
        user_data_element: fields.user_data_element,
        data: [...fields.data],
        xml_problem:
          problem !== null && typeof problem === "object"
            ? problem.kind
            : problem,
        xml_node_limit:
          problem !== null && typeof problem === "object"
            ? { maximum: problem.maximum, required: problem.required }
            : null,
      });
    }
    // The endpoints describe the first and last RECORD, not the first and last
    // record that happened to carry a value: taking the first non-null would
    // report an inner record's timestamp (or id) when an endpoint is unset.
    if (events === 0) {
      first = recordId;
      firstTs = timestamp(chunk, cursor + 16).milliseconds;
    }
    last = recordId;
    lastCursor = cursor;
    events += 1;
    cursor += size;
  }
  state.records += events;
  if (events > 0) lastTs = timestamp(chunk, lastCursor + 16).milliseconds;
  return {
    chunk_number: chunkNumber,
    ordinal,
    bytes: chunk.length,
    events,
    first_event_record_id: first,
    last_event_record_id: last,
    first_timestamp_ms: firstTs,
    last_timestamp_ms: lastTs,
    checksum: chunkChecksumMatches(chunk, reading) ? "matched" : "mismatched",
    damaged,
    withoutXml,
    nodeLimitRefused,
  };
};

/** Every XML-derived field a record carries when its document could not be read. */
const EMPTY_XML = {
  channel: null,
  provider_name: null,
  provider_guid: null,
  event_id: null,
  version: null,
  level: null,
  task: null,
  opcode: null,
  keywords: null,
  timestamp: null,
  computer: null,
  record_id: null,
  activity_id: null,
  related_activity_id: null,
  process_id: null,
  thread_id: null,
  user_id: null,
  user_data_element: null,
  data: [],
} as const;

const coverage = (
  complete: boolean,
  withoutXml: number,
  nodeLimitRefused: number,
  hasPayloadValues: boolean,
): EvtxArchive["source_coverage"] => ({
  scope: "record-headers",
  status: complete ? "complete-within-scope" : "partial",
  event_xml: withoutXml === 0 ? "decoded" : "partial",
  typed_payload_values: hasPayloadValues ? "decoded" : "not-decoded",
  templates: "not-resolved",
  record_checksums: "not-verified",
  network: "not-contacted",
  xml_projection_limit:
    nodeLimitRefused === 0
      ? "not-reached"
      : nodeLimitRefused === withoutXml
        ? "refused-every-undecoded-record"
        : "refused-some-records",
});

const LIMITATIONS = [
  "Record headers and embedded event XML are read; event templates are not resolved.",
  "UserData contents and binary event payloads are not decoded.",
  "Only the chunk header checksum is evaluated; per-record integrity and template resolution are not verified.",
];

/** The selected window over every record the walk examined. */
const recordPage = (state: DecodeState): EvtxArchive["page"] => {
  const end = state.offset + state.events.length;
  return {
    offset: state.offset,
    limit: state.maxRecords,
    returned: state.events.length,
    total: state.records,
    next_offset: end < state.records ? end : null,
  };
};

const emptyArchive = (
  artifact: EvtxArchiveArtifact,
  state: DecodeState,
): EvtxArchive => ({
  archive_id: digest("evtx_archive", artifact.sha256),
  format: "evtx",
  artifact,
  file_version: {
    major: 0,
    minor: 0,
    header_block_bytes: 0,
    chunk_count: 0,
    physical_chunk_count: 0,
  },
  chunks: [],
  events: [],
  page: recordPage(state),
  diagnostics: withIds(state.diagnostics, artifact.sha256),
  summary: {
    chunks: 0,
    events: 0,
    events_without_xml: 0,
    diagnostics: state.diagnostics.length,
  },
  source_coverage: coverage(false, 0, 0, false),
  limitations: LIMITATIONS,
});

const withIds = (diagnostics: readonly Diagnostic[], artifactDigest: string) =>
  diagnostics.map((entry, index) => ({
    ...entry,
    diagnostic_id: digest("evtx_diagnostic", artifactDigest, index, entry.code),
  }));

export const parseEvtxArchive = (
  bytes: Buffer,
  artifact: EvtxArchiveArtifact,
  options: { readonly offset: number; readonly maxRecords: number },
): Result<EvtxArchive, never> => {
  const state: DecodeState = {
    artifactDigest: artifact.sha256,
    events: [],
    diagnostics: [],
    offset: options.offset,
    maxRecords: options.maxRecords,
    records: 0,
    nodeLimitRefused: 0,
    diagnosticsSuppressed: false,
  };
  if (!hasEvtxHeader(bytes)) {
    diagnose(
      state,
      null,
      null,
      "not-an-evtx-file",
      "The file does not start with the ElfFile signature.",
    );
    return ok(emptyArchive(artifact, state));
  }
  if (bytes.length < FILE_HEADER_BYTES) {
    diagnose(
      state,
      null,
      null,
      "invalid-header",
      "The EVTX file header is truncated before its 128-byte extent.",
    );
    return ok(emptyArchive(artifact, state));
  }
  const headerBlockBytes = reader(bytes).u16(0x28);
  if (headerBlockBytes < FILE_HEADER_BYTES) {
    diagnose(
      state,
      null,
      null,
      "invalid-header",
      `The file header states a ${headerBlockBytes}-byte header block, which is smaller than its own 128-byte header.`,
    );
    return ok(emptyArchive(artifact, state));
  }
  const chunkCount = Math.max(
    0,
    Math.floor((bytes.length - headerBlockBytes) / EVTX_ARCHIVE_CHUNK_BYTES),
  );
  const declaredChunkCount = reader(bytes).u32(0x2a);
  const slot = (index: number) => {
    const start = headerBlockBytes + index * EVTX_ARCHIVE_CHUNK_BYTES;
    return bytes.subarray(start, start + EVTX_ARCHIVE_CHUNK_BYTES);
  };
  // Exported logs keep zero-filled slots after the declared chunks. As in
  // libevtx and omerbenamram/evtx, such a slot is unused space; a nonzero slot
  // there may hold recoverable data, so it is still read and diagnosed.
  const unusedSlots = new Set<number>();
  for (let index = declaredChunkCount; index < chunkCount; index += 1)
    if (slot(index).equals(EMPTY_CHUNK_SLOT)) unusedSlots.add(index);
  const usedSlotCount = chunkCount - unusedSlots.size;
  if (declaredChunkCount !== usedSlotCount)
    diagnose(
      state,
      null,
      null,
      "chunk-count-mismatch",
      `The file header declares ${declaredChunkCount} chunks, but ${usedSlotCount} complete chunk-sized slots are present, not counting zero-filled slots after the declared chunks.`,
    );
  if (headerBlockBytes > bytes.length)
    diagnose(
      state,
      null,
      null,
      "invalid-header",
      `The ${headerBlockBytes}-byte header block extends beyond the file.`,
    );
  else if ((bytes.length - headerBlockBytes) % EVTX_ARCHIVE_CHUNK_BYTES !== 0)
    diagnose(
      state,
      chunkCount,
      null,
      "invalid-chunk",
      "The final chunk is incomplete and was not inventoried.",
    );
  const chunks: EvtxArchive["chunks"] = [];
  let withoutXml = 0;
  let nodeLimitRefused = 0;
  for (let index = 0; index < chunkCount; index += 1) {
    if (unusedSlots.has(index)) continue;
    const chunk = slot(index);
    if (chunk.toString("latin1", 0, 8) !== CHUNK_MAGIC) {
      diagnose(
        state,
        index,
        null,
        "invalid-chunk",
        "Chunk does not start with the ElfChnk signature and was skipped.",
      );
      continue;
    }
    // Record numbers and identifiers are distinct header fields; compare the
    // record identifiers with the stated endpoints at 0x18 and 0x20.
    const statedFirstRecordId = readRecordId(reader(chunk), 0x18);
    const statedLastRecordId = readRecordId(reader(chunk), 0x20);
    const inventory = readChunk(chunk, index, index, state);
    withoutXml += inventory.withoutXml;
    nodeLimitRefused += inventory.nodeLimitRefused;
    if (
      inventory.first_event_record_id !== null &&
      statedFirstRecordId !== inventory.first_event_record_id
    )
      diagnose(
        state,
        index,
        null,
        "first-record-id-mismatch",
        `Chunk at position ${index} states its first record identifier is ${statedFirstRecordId}, but the first record reads ${inventory.first_event_record_id}.`,
      );
    if (
      !inventory.damaged &&
      inventory.last_event_record_id !== null &&
      statedLastRecordId !== inventory.last_event_record_id
    )
      diagnose(
        state,
        index,
        null,
        "last-record-id-mismatch",
        `Chunk at position ${index} states its last record identifier is ${statedLastRecordId}, but the last record reads ${inventory.last_event_record_id}.`,
      );
    // A mismatched header checksum stays visible in `chunks[].checksum`, but
    // the summary view omits `chunks`, so an analyst reading only the summary
    // would see zero diagnostics and complete coverage over a chunk whose
    // stored checksum does not describe its bytes.
    if (inventory.checksum === "mismatched")
      diagnose(
        state,
        index,
        null,
        "chunk-checksum-mismatch",
        `Chunk at position ${index} stores a header checksum that does not match its bytes.`,
      );
    // A damaged record ends the walk where the list is malformed, so the
    // records after it were never examined. Their chunk's ending facts are
    // unknown, and publishing the last good record there would claim the chunk
    // ends on it.
    chunks.push({
      chunk_number: inventory.chunk_number,
      ordinal: inventory.ordinal,
      bytes: inventory.bytes,
      first_event_record_id: inventory.first_event_record_id,
      last_event_record_id: inventory.damaged
        ? null
        : inventory.last_event_record_id,
      first_timestamp_ms: inventory.first_timestamp_ms,
      last_timestamp_ms: inventory.damaged ? null : inventory.last_timestamp_ms,
      events: inventory.events,
      checksum: inventory.checksum,
    });
  }
  if (state.diagnosticsSuppressed)
    state.diagnostics.push({
      chunk_number: null,
      ordinal: null,
      code: "diagnostic-limit-reached",
      message: `More than ${EVTX_ARCHIVE_MAX_DIAGNOSTICS} diagnostics; the rest were summarised.`,
    });
  // Coverage describes what the walk lost, so it is decided before the page
  // note: records outside the selected window were examined, not lost.
  const complete =
    !state.diagnosticsSuppressed &&
    state.diagnostics.length === 0 &&
    chunks.length === usedSlotCount;
  const page = recordPage(state);
  if (page.next_offset !== null)
    state.diagnostics.push({
      chunk_number: null,
      ordinal: page.next_offset,
      code: "record-limit-reached",
      message: `Listed ${page.returned} of ${page.total} records at max_records=${page.limit}; repeat with offset=${page.next_offset} for the next records.`,
    });
  return ok({
    archive_id: digest("evtx_archive", artifact.sha256),
    format: "evtx",
    artifact,
    file_version: {
      // `0x18` is the next-record identifier, not a version field; EVTX
      // stores the minor version at `0x24` and the major at `0x26`.
      major: reader(bytes).u16(0x26),
      minor: reader(bytes).u16(0x24),
      header_block_bytes: headerBlockBytes,
      chunk_count: declaredChunkCount,
      physical_chunk_count: chunkCount,
    },
    chunks,
    events: state.events,
    page,
    diagnostics: withIds(state.diagnostics, artifact.sha256),
    summary: {
      chunks: chunks.length,
      events: state.events.length,
      events_without_xml: withoutXml,
      diagnostics: state.diagnostics.length,
    },
    source_coverage: coverage(
      complete,
      withoutXml,
      nodeLimitRefused,
      state.events.some((event) =>
        event.data?.some((entry) => entry.value !== null),
      ),
    ),
    limitations: LIMITATIONS,
  });
};
