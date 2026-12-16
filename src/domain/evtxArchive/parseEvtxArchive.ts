import { crc32 } from "node:zlib";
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
const RECORD_ENDPOINTS = ["first", "last"] as const;
const FILE_HEADER_BYTES = 128;
const NO_HEADER_CHECKSUM = 0x4;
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
  maxRecordId: bigint | null;
  withoutXml: number;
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

/**
 * EVTX stores the checksum as CRC32 over the 512-byte chunk header, skipping
 * bytes `0x78..0x7f`, including the stored checksum at `0x7c`.
 */
const chunkHeaderChecksum = (
  chunk: Buffer,
  reading: BinaryReader,
): EvtxArchive["chunks"][number]["checksum"] => {
  if ((reading.u32(0x78) & NO_HEADER_CHECKSUM) !== 0) return "not-checked";
  const prefixCrc = crc32(chunk.subarray(0, 0x78));
  const checksum = crc32(chunk.subarray(0x80, CHUNK_HEADER_BYTES), prefixCrc);
  return checksum === reading.u32(0x7c) ? "matched" : "mismatched";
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

/**
 * Walks one chunk's record list. Bytes at or after the free-space offset are
 * unused; non-zero bytes before it that the walk never reaches are diagnosed.
 */
const readChunk = (
  chunk: Buffer,
  chunkNumber: number,
  ordinal: number,
  state: DecodeState,
): EvtxArchive["chunks"][number] => {
  let cursor = CHUNK_HEADER_BYTES;
  let first: string | null = null;
  let last: string | null = null;
  let firstTs: number | null = null;
  let events = 0;
  let truncation: string | null = null;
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
      truncation = `Unexpected bytes at byte ${cursor} before the chunk's free space.`;
      break;
    }
    const size = reading.u32(cursor + 4);
    if (
      size < RECORD_MIN_BYTES ||
      cursor + size > recordLimit ||
      (cursor < lastRecordOffset && cursor + size > lastRecordOffset)
    ) {
      truncation = `Record at byte ${cursor} declares ${size} bytes, inconsistent with the declared last-record or free-space offset.`;
      break;
    }
    if (reading.u32(cursor + size - 4) !== size) {
      truncation = `Record at byte ${cursor} has a trailing size that disagrees with its ${size}-byte header extent.`;
      break;
    }
    const recordOrdinal = startOrdinal + events;
    const recordIdValue = reading.word(cursor + 8, 64);
    const recordId = recordIdValue.toString();
    if (state.maxRecordId === null || recordIdValue > state.maxRecordId)
      state.maxRecordId = recordIdValue;
    // Every record is walked so chunk facts and the total cover the whole
    // file, but only the selected page is materialised.
    if (
      recordOrdinal >= state.offset &&
      state.events.length < state.maxRecords
    ) {
      const written = timestamp(chunk, cursor + 16);
      const xmlStart = cursor + RECORD_HEADER_BYTES;
      const xmlEnd = cursor + size - 4;
      const xml =
        xmlEnd <= xmlStart
          ? { ok: false as const, problem: "empty" as const }
          : readEvtxEventXml(chunk.subarray(xmlStart, xmlEnd));
      if (!xml.ok) state.withoutXml += 1;
      const fields = xml.ok ? xml.value : EMPTY_XML;
      const problem = xml.ok ? null : xml.problem;
      if (problem !== null && typeof problem === "object")
        state.nodeLimitRefused += 1;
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
  if (truncation !== null)
    diagnose(
      state,
      chunkNumber,
      startOrdinal + events,
      "truncated-record",
      truncation,
    );
  // Archived chunks set the free-space offset to the chunk end with zero
  // padding after the last record; non-zero bytes there were never walked.
  const unexamined =
    truncation === null &&
    validOffset &&
    validLast &&
    chunk.subarray(cursor, recordLimit).some((byte) => byte !== 0);
  if (unexamined)
    diagnose(
      state,
      chunkNumber,
      startOrdinal + events,
      "invalid-chunk",
      `Non-zero bytes between byte ${cursor} and the free-space offset ${recordLimit} were not inventoried; the declared last record does not reach the end of the used region.`,
    );
  state.records += events;
  // Record numbers and identifiers are distinct header fields; compare the
  // record identifiers with the stated endpoints at 0x18 and 0x20. An empty
  // chunk stating an endpoint claims records the walk did not observe.
  const stated = {
    first: readRecordId(reading, 0x18),
    last: readRecordId(reading, 0x20),
  };
  const observed = {
    first,
    last: truncation === null && !unexamined ? last : null,
  };
  for (const endpoint of RECORD_ENDPOINTS) {
    const seen = observed[endpoint];
    if (seen !== null && stated[endpoint] !== seen)
      diagnose(
        state,
        chunkNumber,
        null,
        `${endpoint}-record-id-mismatch`,
        `Chunk at position ${chunkNumber} states its ${endpoint} record identifier is ${stated[endpoint]}, but the ${endpoint} record reads ${seen}.`,
      );
    else if (validOffset && empty && stated[endpoint] !== "0")
      diagnose(
        state,
        chunkNumber,
        null,
        `${endpoint}-record-id-mismatch`,
        `Chunk at position ${chunkNumber} states its ${endpoint} record identifier is ${stated[endpoint]}, but the chunk contains no records.`,
      );
  }
  // A damaged or unexamined tail leaves the true final record unobserved.
  const lastTs =
    truncation === null && !unexamined && events > 0
      ? timestamp(chunk, lastCursor + 16).milliseconds
      : null;
  return {
    chunk_number: chunkNumber,
    ordinal,
    bytes: chunk.length,
    first_event_record_id: first,
    last_event_record_id: truncation === null && !unexamined ? last : null,
    first_timestamp_ms: firstTs,
    last_timestamp_ms: lastTs,
    events,
    checksum: chunkHeaderChecksum(chunk, reading),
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
  "File and chunk header checksums are evaluated when enabled; per-record integrity and template resolution are not verified.",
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
    maxRecordId: null,
    withoutXml: 0,
    nodeLimitRefused: 0,
    diagnosticsSuppressed: false,
  };
  let limitations: readonly string[] = LIMITATIONS;
  const finish = (
    fileVersion: EvtxArchive["file_version"] = {
      major: 0,
      minor: 0,
      header_block_bytes: 0,
      chunk_count: 0,
      physical_chunk_count: 0,
    },
    chunks: EvtxArchive["chunks"] = [],
    page = recordPage(state),
    complete = false,
  ): Result<EvtxArchive, never> =>
    ok({
      archive_id: digest("evtx_archive", artifact.sha256),
      format: "evtx",
      artifact,
      file_version: fileVersion,
      chunks,
      events: state.events,
      page,
      diagnostics: withIds(state.diagnostics, artifact.sha256),
      summary: {
        chunks: chunks.length,
        events: state.records,
        events_without_xml: state.withoutXml,
        diagnostics: state.diagnostics.length,
      },
      source_coverage: coverage(
        complete,
        state.withoutXml,
        state.nodeLimitRefused,
        state.events.some((event) =>
          event.data?.some((entry) => entry.value !== null),
        ),
      ),
      limitations: [...limitations],
    });
  if (!hasEvtxHeader(bytes)) {
    diagnose(
      state,
      null,
      null,
      "not-an-evtx-file",
      "The file does not start with the ElfFile signature.",
    );
    return finish();
  }
  if (bytes.length < FILE_HEADER_BYTES) {
    diagnose(
      state,
      null,
      null,
      "invalid-header",
      "The EVTX file header is truncated before its 128-byte extent.",
    );
    return finish();
  }
  const header = reader(bytes);
  const headerBlockBytes = header.u16(0x28);
  const declaredChunkCount = header.u32(0x2a);
  if (headerBlockBytes < FILE_HEADER_BYTES)
    diagnose(
      state,
      null,
      null,
      "invalid-header",
      `The file header states a ${headerBlockBytes}-byte header block, which is smaller than its own 128-byte header.`,
    );
  const flags = header.u32(0x78);
  if (
    (flags & NO_HEADER_CHECKSUM) === 0 &&
    crc32(bytes.subarray(0, 0x78)) !== header.u32(0x7c)
  )
    diagnose(
      state,
      null,
      null,
      "file-header-checksum-mismatch",
      "The file header stores a checksum that does not match its first 120 bytes.",
    );
  if ((flags & 1) !== 0)
    diagnose(
      state,
      null,
      null,
      "file-header-dirty",
      "The file header marks the log dirty (not cleanly closed); its chunk count and tail records may be stale.",
    );
  // Full alone does not prove records were lost, so it limits claims only.
  if ((flags & 2) !== 0)
    limitations = [
      ...LIMITATIONS,
      "The file header marks the log full; if it wrapped, earlier records may have been overwritten and file order may not be oldest first.",
    ];
  const chunkCount =
    headerBlockBytes < FILE_HEADER_BYTES
      ? 0
      : Math.max(
          0,
          Math.floor(
            (bytes.length - headerBlockBytes) / EVTX_ARCHIVE_CHUNK_BYTES,
          ),
        );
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
  const firstChunkNumber = header.word(0x08, 64);
  const lastChunkNumber = header.word(0x10, 64);
  const spanMatches =
    declaredChunkCount === 0
      ? firstChunkNumber === 0n &&
        (lastChunkNumber === 0xffffffffffffffffn ||
          (lastChunkNumber === 0n && usedSlotCount === 0))
      : lastChunkNumber - firstChunkNumber + 1n === BigInt(declaredChunkCount);
  if (!spanMatches)
    diagnose(
      state,
      null,
      null,
      "chunk-number-mismatch",
      `The file header states first and last chunk numbers ${firstChunkNumber} and ${lastChunkNumber}, which do not span the declared ${declaredChunkCount} chunk(s).`,
    );
  if (headerBlockBytes < FILE_HEADER_BYTES) return finish();
  const headerDiagnostics = state.diagnostics.length;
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
    const inventory = readChunk(chunk, index, index, state);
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
    chunks.push(inventory);
  }
  const nextRecordId = header.word(0x18, 64);
  if (
    !state.diagnosticsSuppressed &&
    state.diagnostics.length === headerDiagnostics &&
    state.maxRecordId !== null &&
    nextRecordId !== state.maxRecordId + 1n
  )
    diagnose(
      state,
      null,
      null,
      "next-record-id-mismatch",
      `The file header states the next record identifier is ${nextRecordId}, but the highest observed record identifier is ${state.maxRecordId}.`,
    );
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
    state.diagnostics.length === 0 && chunks.length === usedSlotCount;
  const page = recordPage(state);
  if (page.next_offset !== null)
    state.diagnostics.push({
      chunk_number: null,
      ordinal: page.next_offset,
      code: "record-limit-reached",
      message: `Listed ${page.returned} of ${page.total} records at max_records=${page.limit}; repeat with offset=${page.next_offset} for the next records.`,
    });
  return finish(
    {
      // `0x18` is the next-record identifier, not a version field; EVTX
      // stores the minor version at `0x24` and the major at `0x26`.
      major: header.u16(0x26),
      minor: header.u16(0x24),
      header_block_bytes: headerBlockBytes,
      chunk_count: declaredChunkCount,
      physical_chunk_count: chunkCount,
    },
    chunks,
    page,
    complete,
  );
};
