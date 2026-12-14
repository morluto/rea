import { createHash } from "node:crypto";
import { evtxChunkChecksum as chunkCrc } from "../../../tests/fixtures/evtxLog.js";
import { describe, expect, it } from "vitest";
import { evtxArchiveSchema } from "./evtxArchive.js";
import { parseEvtxArchive } from "./parseEvtxArchive.js";
import type { EvtxArchive } from "./evtxArchive.js";

const artifact = {
  path: "/artifacts/Security.evtx",
  sha256: "a".repeat(64),
  bytes: 0,
};

const FILE_HEADER_BYTES = 128;
const CHUNK_BYTES = 65_536;
const CHUNK_HEADER_BYTES = 512;

/** Builds a 128-byte file header with the fields this inventory reads. */
const fileHeader = (chunks: number): Buffer => {
  const header = Buffer.alloc(FILE_HEADER_BYTES);
  header.write("ElfFile\u0000", 0, "latin1");
  // The version lives at 0x24 (minor) / 0x26 (major); 0x18 is the
  // next-record identifier, which a real file advances with its record count.
  header.writeUInt16LE(1, 0x24);
  header.writeUInt16LE(3, 0x26);
  header.writeBigUInt64LE(7n, 0x18);
  header.writeUInt16LE(FILE_HEADER_BYTES, 0x28);
  header.writeUInt32LE(chunks, 0x2a);
  return header;
};

/** A record header, filler standing in for event XML, and its required size trailer. */
const record = (recordId: number | bigint, xmlBytes = 32): Buffer => {
  const bytes = Buffer.alloc(24 + xmlBytes + 4);
  bytes.writeUInt32LE(0x00002a2a, 0);
  bytes.writeUInt32LE(bytes.length, 4);
  bytes.writeBigUInt64LE(BigInt(recordId), 8);
  bytes.writeBigUInt64LE(0n, 16);
  bytes.writeUInt32LE(bytes.length, bytes.length - 4);
  return bytes;
};

const readRecordId = (bytes: Buffer): bigint => bytes.readBigUInt64LE(8);

const withTimestamp = (bytes: Buffer, ms: number): Buffer => {
  const ticks = BigInt(ms + 11_644_473_600_000) * 10_000n;
  bytes.writeBigUInt64LE(ticks, 16);
  return bytes;
};

const chunk = (
  number: number,
  records: readonly Buffer[],
  /** Chunk record identifier, independent of its record number. */
  statedFirstRecordNumber = records[0] !== undefined
    ? readRecordId(records[0])
    : number,
): Buffer => {
  const bytes = Buffer.alloc(CHUNK_BYTES);
  bytes.write("ElfChnk\u0000", 0, "latin1");
  bytes.writeBigUInt64LE(BigInt(number), 8);
  bytes.writeBigUInt64LE(BigInt(statedFirstRecordNumber), 0x18);
  bytes.writeBigUInt64LE(
    records.length === 0 ? 0n : readRecordId(records.at(-1)!),
    0x20,
  );
  let cursor = CHUNK_HEADER_BYTES;
  for (const entry of records) {
    bytes.writeUInt32LE(cursor, 0x2c);
    // `subarray` keeps the parent's storage, so copy only the entry's own bytes.
    entry.copy(bytes, cursor, 0, entry.length);
    cursor += entry.length;
  }
  // 0x30 is the free-space offset: a real writer maintains it, and the parser
  // uses it to stop before stale bytes. Leave it at 0 and every chunk would
  // read as fully used.
  bytes.writeUInt32LE(cursor, 0x30);
  // A chunk this builder produces is intact, so it carries a valid signature.
  bytes.writeUInt32LE(chunkCrc(bytes), 0x7c);
  return bytes;
};

const evtx = (chunks: readonly Buffer[]): Buffer =>
  Buffer.concat([fileHeader(chunks.length), ...chunks]);

const parse = (bytes: Buffer, options = {}) =>
  parseEvtxArchive(
    bytes,
    {
      ...artifact,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    {
      offset: 0,
      maxRecords: 100,
      ...options,
    },
  );

const parsed = (bytes: Buffer, options = {}): EvtxArchive => {
  const result = parse(bytes, options);
  if (!result.ok) throw new Error("expected a parsed log");
  return result.value;
};

const parseChunk = (...args: Parameters<typeof chunk>): EvtxArchive =>
  parsed(evtx([chunk(...args)]));

describe("parseEvtxArchive", () => {
  it("inventories records across chunks in file order", () => {
    const archive = parsed(
      evtx([chunk(0, [record(1), record(2)]), chunk(1, [record(3)])]),
    );
    expect(archive.format).toBe("evtx");
    expect(archive.file_version.major).toBe(3);
    expect(archive.file_version.chunk_count).toBe(2);
    expect(archive.chunks).toHaveLength(2);
    expect(archive.events.map((event) => event.event_record_id)).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(archive.events.map((event) => event.ordinal)).toEqual([0, 1, 2]);
    expect(archive.summary.events).toBe(3);
    expect(archive.source_coverage.status).toBe("complete-within-scope");
  });

  it("emits identifiers the declared output schema accepts", () => {
    // MCP registers evtxArchiveSchema as the success output schema, so an
    // underscore-less identifier fails the whole inspection at the boundary
    // rather than here. Parse through the schema, not just the parser.
    const archive = evtx([chunk(0, [record(1), record(2)])]);
    expect(evtxArchiveSchema.safeParse(parsed(archive)).success).toBe(true);
    // An empty inventory still carries an archive_id, so it needs the check.
    const empty = evtx([]);
    expect(evtxArchiveSchema.safeParse(parsed(empty)).success).toBe(true);
  });

  it("reads a report saved before the reader decoded XML", () => {
    // A bundle saved from main has records with only header fields, no
    // `xml_problem`, and coverage stating the XML was not decoded. Requirements
    // added after it must not make the saved parent unreadable.
    const current = parsed(evtx([chunk(0, [record(1)])]));
    const saved = {
      ...current,
      events: current.events.map(
        ({
          channel: _channel,
          provider_name: _providerName,
          provider_guid: _providerGuid,
          xml_event_id: _xmlEventId,
          version: _version,
          level: _level,
          task: _task,
          opcode: _opcode,
          keywords: _keywords,
          event_timestamp: _eventTimestamp,
          computer: _computer,
          xml_record_id: _xmlRecordId,
          activity_id: _activityId,
          related_activity_id: _relatedActivityId,
          process_id: _processId,
          thread_id: _threadId,
          user_id: _userId,
          user_data_element: _userDataElement,
          data: _data,
          xml_problem: _xmlProblem,
          ...header
        }) => header,
      ),
      source_coverage: {
        ...current.source_coverage,
        event_xml: "not-decoded" as const,
      },
    };
    const checked = evtxArchiveSchema.safeParse(saved);
    expect(checked.success).toBe(true);
    if (checked.success)
      expect(checked.data.events[0]?.user_id).toBeUndefined();
  });

  it("keeps record numbers distinct across wrapped logs", () => {
    // A wrapped log restarts record numbering; provenance must not collide.
    const archive = parsed(
      evtx([chunk(1, [record(1)]), chunk(1, [record(1)])]),
    );
    expect(archive.events.map((event) => event.event_record_id)).toEqual([
      "1",
      "1",
    ]);
    expect(archive.events[0]?.event_id).not.toBe(archive.events[1]?.event_id);
    // The chunk number is the physical position, never the record number the
    // header states.
    expect(archive.chunks.map((entry) => entry.chunk_number)).toEqual([0, 1]);
  });

  it("numbers chunks by position even when their records start elsewhere", () => {
    // Intact chunks whose first record is not 1 — a wrapped or mid-stream
    // export. The header field is a record number, so it must neither rename
    // the chunk nor raise a mismatch against the physical position.
    const archive = parsed(
      evtx([chunk(37, [record(37)]), chunk(38, [record(38)])]),
    );
    expect(archive.chunks.map((entry) => entry.chunk_number)).toEqual([0, 1]);
    expect(archive.events.map((event) => event.chunk_number)).toEqual([0, 1]);
    expect(archive.diagnostics.map((entry) => entry.code)).not.toContain(
      "first-record-id-mismatch",
    );
  });

  it("reports the record header timestamp as the file states it", () => {
    const archive = parseChunk(0, [
      withTimestamp(record(7), 1_700_000_000_000),
    ]);
    expect(archive.events[0]?.header_timestamp_ms).toBe(1_700_000_000_000);
    expect(archive.events[0]?.header_timestamp).toBe(
      "2023-11-14T22:13:20.0000000Z",
    );
  });

  it("takes the endpoints from the first and last record, not from the first value", () => {
    // An unset timestamp on either end must stay null instead of borrowing an
    // inner record's value.
    const archive = parseChunk(1, [
      record(1),
      withTimestamp(record(2), 1_700_000_000_000),
      record(3),
    ]);
    expect(archive.chunks[0]?.first_timestamp_ms).toBeNull();
    expect(archive.chunks[0]?.last_timestamp_ms).toBeNull();

    const head = parseChunk(1, [withTimestamp(record(1), 1_700_000_000_000)]);
    expect(head.chunks[0]?.first_timestamp_ms).toBe(1_700_000_000_000);
    expect(head.chunks[0]?.last_timestamp_ms).toBe(1_700_000_000_000);
  });

  it("preserves full-width record identifiers and compares their exact values", () => {
    const ids = [
      BigInt(Number.MAX_SAFE_INTEGER),
      BigInt(Number.MAX_SAFE_INTEGER) + 1n,
      0xffffffffffffffffn,
    ];
    const archive = parseChunk(
      0,
      ids.map((id) => record(id)),
    );
    expect(archive.events.map((event) => event.event_record_id)).toEqual(
      ids.map(String),
    );
    expect(archive.chunks[0]?.first_event_record_id).toBe(ids[0]!.toString());
    expect(archive.chunks[0]?.last_event_record_id).toBe(ids[2]!.toString());
    expect(archive.source_coverage.status).toBe("complete-within-scope");
    expect(evtxArchiveSchema.safeParse(archive).success).toBe(true);
    const mismatch = chunk(0, [record(ids[2]!)], ids[1]!);
    expect(parsed(evtx([mismatch])).diagnostics.map((d) => d.code)).toContain(
      "first-record-id-mismatch",
    );
  });

  it("accepts chunk timestamps from before 1970", () => {
    // `timestampMs` admits them as negative Unix milliseconds, so the output
    // schema must not reject the chunk fields it feeds.
    const archive = parseChunk(1, [withTimestamp(record(1), -100_000_000_000)]);
    expect(archive.chunks[0]?.first_timestamp_ms).toBe(-100_000_000_000);
    expect(evtxArchiveSchema.safeParse(archive).success).toBe(true);
  });

  it("leaves an unset record timestamp null rather than epoch zero", () => {
    const archive = parseChunk(0, [record(7)]);
    expect(archive.events[0]?.header_timestamp_ms).toBeNull();
    expect(archive.events[0]?.header_timestamp).toBeNull();
  });

  it("reports a chunk whose stated first record disagrees with its first record", () => {
    const archive = parseChunk(5, [record(9)], 5);
    expect(archive.diagnostics.map((entry) => entry.code)).toContain(
      "first-record-id-mismatch",
    );
  });

  it("does not compare a record number to a record identifier", () => {
    const archive = parseChunk(5, [record(9)], 9);
    expect(archive.diagnostics.map((entry) => entry.code)).not.toContain(
      "first-record-id-mismatch",
    );
  });
});

/**
 * A record whose payload is a real event document, so the parser's XML path
 * runs. `record()` above leaves filler bytes, which decode as ill-formed XML
 * and are reported per record rather than failing the inventory.
 */
const xmlRecord = (recordId: number, eventId: number): Buffer => {
  const payload = Buffer.concat([
    Buffer.from(
      `<Event xmlns="http://schemas.microsoft.com/win/2004/08/events/event"><System><EventID>${String(eventId)}</EventID><Channel>Security</Channel></System><EventData><Data Name="User">alice</Data></EventData></Event>`,
      "utf16le",
    ),
  ]);
  const bytes = Buffer.alloc(24 + payload.length + 4);
  bytes.writeUInt32LE(0x00002a2a, 0);
  bytes.writeUInt32LE(bytes.length, 4);
  bytes.writeBigUInt64LE(BigInt(recordId), 8);
  bytes.writeBigUInt64LE(0n, 16);
  payload.copy(bytes, 24);
  bytes.writeUInt32LE(bytes.length, bytes.length - 4);
  return bytes;
};

/** A record whose payload is the given serialized XML text, for limit cases. */
const xmlRecordText = (recordId: number, xml: string): Buffer => {
  const payload = Buffer.from(xml, "utf8");
  const bytes = Buffer.alloc(24 + payload.length + 4);
  bytes.writeUInt32LE(0x00002a2a, 0);
  bytes.writeUInt32LE(bytes.length, 4);
  bytes.writeBigUInt64LE(BigInt(recordId), 8);
  bytes.writeBigUInt64LE(0n, 16);
  payload.copy(bytes, 24);
  bytes.writeUInt32LE(bytes.length, bytes.length - 4);
  return bytes;
};

describe("parseEvtxArchive record XML", () => {
  it("attaches each record's own XML fields and leaves filler payloads reported", () => {
    const archive = parsed(evtx([chunk(0, [xmlRecord(1, 4624), record(2)])]));
    expect(archive.events.map((event) => event.xml_event_id)).toEqual([
      "4624",
      null,
    ]);
    expect(archive.events[0]?.channel).toBe("Security");
    expect(archive.events[0]?.data).toEqual([{ name: "User", value: "alice" }]);
    expect(archive.events[0]?.xml_problem).toBeNull();
    // A zeroed filler payload is a token run, not text, so it is unsupported
    // rather than an empty document.
    expect(archive.events[1]?.xml_problem).toBe("binary-xml");
    expect(archive.summary.events_without_xml).toBe(1);
    // Header facts and coverage stay independent of whether XML decoded.
    expect(archive.events.map((event) => event.event_record_id)).toEqual([
      "1",
      "2",
    ]);
    expect(archive.source_coverage.event_xml).toBe("partial");
    expect(archive.source_coverage.status).toBe("complete-within-scope");
  });

  it("reports every listed record's XML as decoded when all documents parse", () => {
    const archive = parsed(evtx([chunk(0, [xmlRecord(1, 1)])]));
    expect(archive.source_coverage.event_xml).toBe("decoded");
    expect(archive.source_coverage.xml_projection_limit).toBe("not-reached");
    expect(archive.summary.events_without_xml).toBe(0);
  });

  it("carries the node ceiling and count when a record's XML exceeds it", () => {
    // A wide EventData reaches the projection ceiling before its `data` array
    // is built; the event names the limit and the count rather than just the kind.
    // 4,500 `Data` entries are 9,000 nodes, past the 8,192 ceiling, and still
    // fit the chunk's 64 KiB.
    const huge = `<Event><System/><EventData>${"<Data>x</Data>".repeat(4_500)}</EventData></Event>`;
    const archive = parsed(
      evtx([chunk(0, [xmlRecord(1, 1), xmlRecordText(2, huge)])]),
    );
    const refused = archive.events[1];
    expect(refused?.xml_problem).toBe("node-limit");
    expect(refused?.xml_node_limit).toMatchObject({
      maximum: 8_192,
      required: expect.any(Number),
    });
    expect(archive.source_coverage.event_xml).toBe("partial");
    // The mixed report also distinguishes a token-stream refusal: the first
    // record decodes and the second reaches the ceiling, so every undecoded
    // record here is the ceiling.
    expect(archive.source_coverage.xml_projection_limit).toBe(
      "refused-every-undecoded-record",
    );
  });
});

describe("parseEvtxArchive damaged input", () => {
  it("skips a chunk without the ElfChnk signature", () => {
    const broken = Buffer.alloc(CHUNK_BYTES);
    const archive = parsed(evtx([broken]));
    expect(archive.chunks).toHaveLength(0);
    expect(archive.diagnostics.map((entry) => entry.code)).toContain(
      "invalid-chunk",
    );
    expect(archive.source_coverage.status).toBe("partial");
  });

  it("rejects a file without the ElfFile signature", () => {
    const archive = parsed(Buffer.from("not a windows event log"));
    expect(archive.events).toEqual([]);
    expect(archive.diagnostics[0]?.code).toBe("not-an-evtx-file");
    expect(archive.source_coverage.status).toBe("partial");
  });

  it("rejects a header block smaller than the file header", () => {
    const header = fileHeader(0);
    header.writeUInt16LE(4, 0x28);
    const archive = parsed(header);
    expect(archive.diagnostics[0]?.code).toBe("invalid-header");
  });

  it("reports an incomplete final chunk instead of claiming complete coverage", () => {
    const archive = parsed(
      Buffer.concat([evtx([chunk(0, [record(1)])]), Buffer.alloc(200)]),
    );
    expect(archive.events.map((event) => event.event_record_id)).toEqual(["1"]);
    expect(archive.diagnostics.map((entry) => entry.code)).toContain(
      "invalid-chunk",
    );
    expect(archive.source_coverage.status).toBe("partial");
  });

  it("keeps the events before a record that overruns the chunk", () => {
    const good = record(1);
    // The header and its declared size survive; the body the size covers is absent.
    const overrun = record(2, 32);
    overrun.writeUInt32LE(CHUNK_BYTES, 4);
    const archive = parseChunk(0, [good, overrun]);
    expect(archive.events.map((event) => event.event_record_id)).toEqual(["1"]);
    expect(archive.diagnostics.map((entry) => entry.code)).toContain(
      "truncated-record",
    );
    expect(archive.source_coverage.status).toBe("partial");
  });
});

describe("parseEvtxArchive chunk boundaries", () => {
  it("lists a page of records and names the next offset", () => {
    const log = evtx([
      chunk(0, [record(1), record(2)]),
      chunk(1, [record(3), record(4)]),
    ]);
    const first = parsed(log, { maxRecords: 3 });
    expect(first.events.map((event) => event.event_record_id)).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(first.page).toEqual({
      offset: 0,
      limit: 3,
      returned: 3,
      total: 4,
      next_offset: 3,
    });
    // The page note is not parse loss.
    expect(
      first.diagnostics.map(({ code, ordinal }) => [code, ordinal]),
    ).toEqual([["record-limit-reached", 3]]);
    expect(first.diagnostics[0]?.message).toContain("offset=3");
    expect(first.source_coverage.status).toBe("complete-within-scope");
    const next = parsed(log, { offset: 3, maxRecords: 3 });
    expect(
      next.events.map((event) => [event.ordinal, event.event_record_id]),
    ).toEqual([[3, "4"]]);
    expect(next.page).toEqual({
      offset: 3,
      limit: 3,
      returned: 1,
      total: 4,
      next_offset: null,
    });
    expect(next.diagnostics).toEqual([]);
    expect(parsed(log, { offset: 9 }).page).toEqual({
      offset: 9,
      limit: 100,
      returned: 0,
      total: 4,
      next_offset: null,
    });
  });

  it("reports chunk facts for records outside the listed page", () => {
    const archive = parsed(
      evtx([
        chunk(0, [
          withTimestamp(record(1), 1_700_000_000_000),
          withTimestamp(record(2), 1_700_000_001_000),
        ]),
      ]),
      { maxRecords: 1 },
    );
    expect(archive.events.map((event) => event.event_record_id)).toEqual(["1"]);
    expect(archive.chunks[0]).toMatchObject({
      events: 2,
      first_event_record_id: "1",
      first_timestamp_ms: 1_700_000_000_000,
      last_event_record_id: "2",
      last_timestamp_ms: 1_700_000_001_000,
    });
  });

  it("leaves a damage-stopped chunk's ending facts unknown", () => {
    // A zero-byte size on record 2 ends the walk there; the chunk still ends on
    // it, so neither ending field describes the listed record 1.
    const intact = chunk(0, [
      withTimestamp(record(1), 1_700_000_000_000),
      record(2),
    ]);
    const damaged = Buffer.from(intact);
    damaged.writeUInt32LE(0, CHUNK_HEADER_BYTES + record(1).length + 4);
    const archive = parsed(evtx([damaged]));
    expect(archive.events.map((event) => event.event_record_id)).toEqual(["1"]);
    expect(archive.diagnostics.map((entry) => entry.code)).toContain(
      "truncated-record",
    );
    expect(archive.chunks[0]?.first_event_record_id).toBe("1");
    expect(archive.chunks[0]?.last_event_record_id).toBeNull();
    expect(archive.chunks[0]?.last_timestamp_ms).toBeNull();
  });

  it("accepts an empty log as an empty inventory", () => {
    const archive = parseChunk(0, []);
    expect(archive.events).toEqual([]);
    expect(archive.chunks).toHaveLength(1);
    expect(archive.diagnostics).toEqual([]);
    expect(archive.source_coverage.status).toBe("complete-within-scope");
  });
});

describe("parseEvtxArchive chunk headers", () => {
  it("checks the documented header bytes against an independently computed CRC", () => {
    const signed = chunk(0, []);
    // Python zlib.crc32 of 0x00..0x77 + 0x80..0x1ff for this header.
    signed.writeUInt32LE(0x9c77546c, 0x7c);
    signed.writeUInt32LE(0x12345678, 0x78);
    expect(parsed(evtx([signed])).chunks[0]?.checksum).toBe("matched");
    signed[0x40] = 1;
    const mismatched = parsed(evtx([signed]));
    expect(mismatched.chunks[0]?.checksum).toBe("mismatched");
    // The summary view omits `chunks`; without a diagnostic a reader would
    // see an empty diagnostic list and complete coverage over a chunk whose
    // stored checksum does not describe its bytes.
    expect(mismatched.diagnostics.map((entry) => entry.code)).toContain(
      "chunk-checksum-mismatch",
    );
    expect(mismatched.source_coverage.status).toBe("partial");
  });

  it("does not invent live records when the free-space offset is invalid", () => {
    const broken = chunk(1, [record(7)]);
    broken.writeUInt32LE(0, 0x30);
    const archive = parsed(evtx([broken]));
    expect(archive.events).toEqual([]);
    expect(archive.diagnostics.map((entry) => entry.code)).toContain(
      "invalid-chunk",
    );
    expect(archive.source_coverage.status).toBe("partial");
  });

  it("diagnoses a record between the declared last record and free space", () => {
    const padded = chunk(1, [withTimestamp(record(7), 1_700_000_000_000)]);
    const end = padded.readUInt32LE(0x30);
    const hidden = record(8);
    hidden.copy(padded, end);
    padded.writeUInt32LE(end + hidden.length, 0x30);
    padded.writeUInt32LE(chunkCrc(padded), 0x7c);
    const archive = parsed(evtx([padded]));
    expect(archive.events.map((event) => event.event_record_id)).toEqual(["7"]);
    expect(archive.diagnostics.map((entry) => entry.code)).toEqual([
      "invalid-chunk",
    ]);
    expect(archive.chunks[0]?.last_event_record_id).toBeNull();
    expect(archive.chunks[0]?.last_timestamp_ms).toBeNull();
    expect(archive.source_coverage.status).toBe("partial");
  });

  it("accepts zero padding between the last record and free space", () => {
    const padded = chunk(1, [record(7)]);
    padded.writeUInt32LE(CHUNK_BYTES, 0x30);
    padded.writeUInt32LE(chunkCrc(padded), 0x7c);
    const archive = parsed(evtx([padded]));
    expect(archive.diagnostics).toEqual([]);
    expect(archive.source_coverage.status).toBe("complete-within-scope");
  });

  it("diagnoses stated record identifiers on an empty chunk", () => {
    const empty = chunk(0, []);
    empty.writeBigUInt64LE(5n, 0x18);
    empty.writeBigUInt64LE(5n, 0x20);
    empty.writeUInt32LE(chunkCrc(empty), 0x7c);
    const archive = parsed(evtx([empty]));
    expect(archive.events).toEqual([]);
    expect(archive.diagnostics.map((entry) => entry.code)).toEqual([
      "first-record-id-mismatch",
      "last-record-id-mismatch",
    ]);
    expect(archive.source_coverage.status).toBe("partial");
  });
  it("reports invalid and unreachable last-record offsets", () => {
    const invalid = chunk(1, [record(7)]);
    invalid.writeUInt32LE(100, 0x2c);
    const invalidResult = parsed(evtx([invalid]));
    expect(invalidResult.events).toEqual([]);
    expect(invalidResult.source_coverage.status).toBe("partial");
    const unreachable = chunk(1, [record(7), record(8)]);
    unreachable.writeUInt32LE(CHUNK_HEADER_BYTES + 1, 0x2c);
    const unreachableResult = parsed(evtx([unreachable]));
    expect(unreachableResult.events).toEqual([]);
    expect(unreachableResult.source_coverage.status).toBe("partial");
  });

  it("keeps the readable prefix when a declared live record has bad magic", () => {
    const damaged = chunk(1, [record(7), record(8)]);
    damaged.writeUInt32LE(0, damaged.readUInt32LE(0x2c));
    const archive = parsed(evtx([damaged]));
    expect(archive.events.map((event) => event.event_record_id)).toEqual(["7"]);
    expect(archive.diagnostics.map((entry) => entry.code)).toContain(
      "truncated-record",
    );
    expect(archive.source_coverage.status).toBe("partial");
  });
  it("evaluates the chunk header checksum", () => {
    // An intact chunk is `matched`, not `mismatched`: EVTX signs the header
    // with CRC32 over 0x00..0x77 and 0x80..0x1ff, so the stored value is
    // independent of how many records follow it.
    const intact = parseChunk(0, []);
    expect(intact.chunks[0]?.checksum).toBe("matched");

    const signed = chunk(0, []);
    expect(parsed(evtx([signed])).chunks[0]?.checksum).toBe("matched");

    // One bit off the stored value is enough to fail it.
    signed.writeUInt32LE((chunkCrc(signed) ^ 1) >>> 0, 0x7c);
    expect(parsed(evtx([signed])).chunks[0]?.checksum).toBe("mismatched");
  });

  it("does not inventory stale bytes after the chunk's free-space offset", () => {
    // A wrapped chunk discards records without zeroing them. The bytes past
    // 0x30 are unused, so a record header that survives there is not a record.
    const wrapped = chunk(1, [record(7)]);
    record(8).copy(wrapped, wrapped.readUInt32LE(0x30));
    const archive = parsed(evtx([wrapped]));
    expect(archive.chunks[0]?.events).toBe(1);
    expect(archive.events.map((event) => event.event_record_id)).toEqual(["7"]);
    expect(archive.diagnostics).toEqual([]);
    expect(archive.source_coverage.status).toBe("complete-within-scope");
  });

  it("does not treat the tail of a wrapped chunk as an error", () => {
    // A wrapped log leaves stale bytes after the last record; those are not a
    // truncation and must not make otherwise intact chunks look damaged.
    const archive = parseChunk(0, [record(1)]);
    expect(archive.diagnostics).toEqual([]);
    expect(archive.chunks[0]?.events).toBe(1);
  });
});

describe("EVTX source fidelity", () => {
  it.each([8, 127])(
    "classifies a %i-byte signed header as truncated EVTX",
    (length) => {
      const bytes = Buffer.alloc(length);
      bytes.write("ElfFile\0");
      const archive = parsed(bytes);
      expect(archive.diagnostics[0]?.code).toBe("invalid-header");
      expect(archive.source_coverage.status).toBe("partial");
    },
  );

  it("keeps source identity independent of path and distinct across artifacts", () => {
    const first = evtx([chunk(0, [record(1)])]);
    const other = evtx([chunk(0, [record(2)])]);
    expect(parsed(first).events[0]?.event_id).not.toBe(
      parsed(other).events[0]?.event_id,
    );
    const source = {
      ...artifact,
      bytes: first.length,
      sha256: createHash("sha256").update(first).digest("hex"),
    };
    const alternate = parseEvtxArchive(
      first,
      { ...source, path: "/artifacts/copy.evtx" },
      { offset: 0, maxRecords: 100 },
    );
    if (!alternate.ok) throw alternate.error;
    expect(parsed(first).events[0]?.event_id).toBe(
      alternate.value.events[0]?.event_id,
    );
    const badA = Buffer.from("broken-a"),
      badB = Buffer.from("broken-b");
    expect(parsed(badA).diagnostics[0]?.diagnostic_id).not.toBe(
      parsed(badB).diagnostics[0]?.diagnostic_id,
    );
  });

  it("retains all seven fractional digits of FILETIME", () => {
    const item = record(1);
    item.writeBigUInt64LE(133444736000001234n, 16);
    const event = parseChunk(0, [item]).events[0];
    expect(event?.header_timestamp).toBe("2023-11-14T22:13:20.0001234Z");
    expect(event?.header_timestamp_ms).toBe(1700000000000);
  });

  it.each([0, 2, 65536])(
    "preserves declared chunk count %i without discarding readable chunks",
    (declared) => {
      const bytes = evtx([chunk(0, [record(1)])]);
      bytes.writeUInt32LE(declared, 0x2a);
      const archive = parsed(bytes);
      expect(archive.file_version).toMatchObject({
        chunk_count: declared,
        physical_chunk_count: 1,
      });
      expect(archive.events).toHaveLength(1);
      expect(archive.diagnostics.map((d) => d.code)).toContain(
        "chunk-count-mismatch",
      );
      expect(archive.source_coverage.status).toBe("partial");
    },
  );

  it("reports a zero-filled slot inside the declared chunk count as invalid", () => {
    // Only slots after the declared count are unused space; a declared chunk
    // that reads as zeros was lost.
    const archive = parsed(
      evtx([chunk(0, [record(1)]), Buffer.alloc(CHUNK_BYTES)]),
    );
    expect(archive.events).toHaveLength(1);
    expect(
      archive.diagnostics.map(({ code, chunk_number }) => [code, chunk_number]),
    ).toEqual([["invalid-chunk", 1]]);
    expect(archive.source_coverage.status).toBe("partial");
  });

  it("checks the last header identifier only after a complete nonempty walk", () => {
    const bytes = chunk(0, [record(1), record(2)]);
    bytes.writeBigUInt64LE(3n, 0x20);
    bytes.writeUInt32LE(chunkCrc(bytes), 0x7c);
    const archive = parsed(evtx([bytes]));
    expect(archive.diagnostics.map((d) => d.code)).toEqual([
      "last-record-id-mismatch",
    ]);
    expect(archive.events).toHaveLength(2);
    expect(archive.source_coverage.status).toBe("partial");
    // The walk covers records past the listed page, so the check still runs.
    expect(
      parsed(evtx([bytes]), { maxRecords: 1 }).diagnostics.map((d) => d.code),
    ).toContain("last-record-id-mismatch");
  });

  it("accepts a minimum record envelope and stops at a mismatched size trailer", () => {
    expect(parseChunk(0, [record(1, 0)]).source_coverage.status).toBe(
      "complete-within-scope",
    );
    const bad = record(2);
    bad.writeUInt32LE(bad.length + 4, bad.length - 4);
    const archive = parseChunk(0, [record(1), bad]);
    expect(archive.events.map((event) => event.event_record_id)).toEqual(["1"]);
    expect(archive.diagnostics.map((d) => d.code)).toContain(
      "truncated-record",
    );
    expect(archive.chunks[0]?.last_event_record_id).toBeNull();
    expect(archive.chunks[0]?.last_timestamp_ms).toBeNull();
    expect(archive.source_coverage.status).toBe("partial");
  });

  it("rejects a header-only record without a trailing size", () => {
    const bad = record(1).subarray(0, 24);
    bad.writeUInt32LE(24, 4);
    const archive = parseChunk(0, [bad]);
    expect(archive.events).toEqual([]);
    expect(archive.diagnostics.map((d) => d.code)).toContain(
      "truncated-record",
    );
  });
});
