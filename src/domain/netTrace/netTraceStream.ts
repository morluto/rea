import { BinaryFormatFailure, BinaryReader } from "../binaryContainer.js";
import { BINARY_GUID_BYTES } from "../binaryGuid.js";
import { readLeb128, ULEB32, ULEB64 } from "../leb128.js";

const FORMAT = "nettrace";
const NESTED_OBJECT_TYPE_CODE = 1;
const OPCODE_TAG = 1;
const HEADER_COMPRESSION = 1;
const EVENT_BLOCK_HEADER_BYTES = 20;
const UINT32_MAX = 0xffffffff;
const NETTRACE_DECODE_BATCH = 2048;

export const netTraceDecodeCheckpoint = (): (() => boolean) => {
  let remaining = NETTRACE_DECODE_BATCH;
  return () => {
    if (--remaining > 0) return false;
    remaining = NETTRACE_DECODE_BATCH;
    return true;
  };
};

export const malformedTrace = (message: string, offset: number) =>
  new BinaryFormatFailure("malformed", message, { format: FORMAT, offset });

export class NetTraceCursor {
  readonly reading: BinaryReader;

  constructor(
    bytes: Buffer,
    public at: number,
    readonly end: number,
    readonly checkpoint: () => boolean,
  ) {
    this.reading = new BinaryReader(bytes.subarray(0, end), true, FORMAT);
  }

  skip(bytes: number, label: string): number {
    const start = this.at;
    if (bytes > this.end - start)
      throw new BinaryFormatFailure(
        "truncated",
        `${label} extends past its enclosing range`,
        { format: FORMAT, offset: start, field: label },
      );
    this.at += bytes;
    return start;
  }

  u8(): number {
    return this.reading.u8(this.skip(1, "8-bit field"));
  }

  u16(): number {
    return this.reading.u16(this.skip(2, "16-bit field"));
  }

  u32(): number {
    return this.reading.u32(this.skip(4, "32-bit field"));
  }

  i32(): number {
    return this.reading.i32(this.skip(4, "32-bit field"));
  }

  i64(): bigint {
    return this.reading.i64(this.skip(8, "64-bit field"));
  }

  u64(): bigint {
    return this.reading.word(this.skip(8, "64-bit field"), 64);
  }

  #variable(encoding: typeof ULEB32): bigint {
    const read = readLeb128(this.reading.bytes, this.at, this.end, encoding);
    if ("failure" in read)
      throw new BinaryFormatFailure(
        read.failure === "truncated" ? "truncated" : "malformed",
        "Variable-length integer is truncated or too large",
        { format: FORMAT, offset: read.at },
      );
    this.at = read.next;
    return read.value;
  }

  variable32(): number {
    return Number(this.#variable(ULEB32));
  }

  variable64(): bigint {
    return this.#variable(ULEB64);
  }

  *skipUtf16(): Generator<void> {
    while (this.u16() !== 0) {
      if (this.checkpoint()) yield;
    }
  }

  *utf16Span(): Generator<void, NetTraceTextSpan> {
    const start = this.at;
    yield* this.skipUtf16();
    return { start, end: this.at - 2 };
  }

  skipZeroPadding(bytes: number, label: string): number {
    const start = this.skip(bytes, label);
    for (let offset = start; offset < start + bytes; offset += 1) {
      if (this.reading.u8(offset) !== 0) {
        this.at = offset;
        throw malformedTrace(
          `${label} contains non-zero byte at offset ${offset}`,
          offset,
        );
      }
    }
    return start;
  }

  align(): void {
    this.skipZeroPadding((4 - (this.at % 4)) % 4, "alignment padding");
  }
}

export interface NetTraceEventHeader {
  metadataId: number;
  sequenceNumber: number;
  captureThreadId: bigint;
  threadId: bigint;
  stackId: number;
  timestamp: bigint;
  activityAt: number | null;
  relatedActivityAt: number | null;
  payloadBytes: number;
}

const readCompressedHeader = (
  cursor: NetTraceCursor,
  header: NetTraceEventHeader,
): void => {
  const flags = cursor.u8();
  if ((flags & 1) !== 0) header.metadataId = cursor.variable32();
  if ((flags & 2) !== 0) {
    header.sequenceNumber =
      (header.sequenceNumber + cursor.variable32()) % (UINT32_MAX + 1);
    header.captureThreadId = cursor.variable64();
    cursor.variable32();
  }
  if (header.metadataId !== 0)
    header.sequenceNumber = (header.sequenceNumber + 1) % (UINT32_MAX + 1);
  if ((flags & 4) !== 0) header.threadId = cursor.variable64();
  if ((flags & 8) !== 0) header.stackId = cursor.variable32();
  header.timestamp = BigInt.asIntN(64, header.timestamp + cursor.variable64());
  if ((flags & 16) !== 0)
    header.activityAt = cursor.skip(BINARY_GUID_BYTES, "activity ID");
  if ((flags & 32) !== 0)
    header.relatedActivityAt = cursor.skip(
      BINARY_GUID_BYTES,
      "related activity ID",
    );
  if ((flags & 128) !== 0) header.payloadBytes = cursor.variable32();
};

const readPlainHeader = (
  cursor: NetTraceCursor,
  header: NetTraceEventHeader,
): number => {
  const eventBytes = cursor.u32();
  const eventEnd = cursor.at + eventBytes;
  header.metadataId = cursor.u32() & 0x7fffffff;
  header.sequenceNumber = cursor.u32();
  header.threadId = cursor.u64();
  header.captureThreadId = cursor.u64();
  cursor.u32();
  header.stackId = cursor.u32();
  header.timestamp = cursor.i64();
  header.activityAt = cursor.skip(BINARY_GUID_BYTES, "activity ID");
  header.relatedActivityAt = cursor.skip(
    BINARY_GUID_BYTES,
    "related activity ID",
  );
  header.payloadBytes = cursor.u32();
  return eventEnd;
};

export function* readEventBlobs(
  cursor: NetTraceCursor,
  visit: (
    header: Readonly<NetTraceEventHeader>,
    payloadAt: number,
  ) => Generator<void> | void,
): Generator<void> {
  const start = cursor.at;
  const headerBytes = cursor.u16();
  const compressed = (cursor.u16() & HEADER_COMPRESSION) !== 0;
  if (headerBytes < EVENT_BLOCK_HEADER_BYTES)
    throw malformedTrace(
      `Event block header states ${headerBytes} bytes, below its ${EVENT_BLOCK_HEADER_BYTES}-byte minimum`,
      start,
    );
  cursor.at = start;
  cursor.skip(headerBytes, "event block header");
  const header: NetTraceEventHeader = {
    metadataId: 0,
    sequenceNumber: 0,
    captureThreadId: 0n,
    threadId: 0n,
    stackId: 0,
    timestamp: 0n,
    activityAt: null,
    relatedActivityAt: null,
    payloadBytes: 0,
  };
  while (cursor.at < cursor.end) {
    const eventAt = cursor.at;
    const plainEnd = compressed ? null : readPlainHeader(cursor, header);
    if (compressed) readCompressedHeader(cursor, header);
    const payloadAt = cursor.skip(header.payloadBytes, "event payload");
    if (plainEnd !== null) {
      const padding = plainEnd - cursor.at;
      if (padding < 0 || padding > 3)
        throw malformedTrace(
          "Event size disagrees with its header and payload extent",
          eventAt,
        );
      cursor.skipZeroPadding(padding, "event padding");
      if (cursor.at < cursor.end) cursor.align();
    }
    const steps = visit(header, payloadAt);
    if (steps !== undefined) yield* steps;
    if (cursor.checkpoint()) yield;
  }
}

interface NetTraceTextSpan {
  readonly start: number;
  readonly end: number;
}

export interface NetTraceEventType {
  readonly metadataId: number;
  readonly providerName: NetTraceTextSpan;
  readonly eventId: number;
  readonly eventName: NetTraceTextSpan;
  readonly keywords: bigint;
  readonly version: number;
  readonly level: number;
}

export function* readEventType(
  cursor: NetTraceCursor,
  metadataId: number,
): Generator<void, NetTraceEventType> {
  return {
    metadataId,
    providerName: yield* cursor.utf16Span(),
    eventId: cursor.i32(),
    eventName: yield* cursor.utf16Span(),
    keywords: cursor.u64(),
    version: cursor.i32(),
    level: cursor.i32(),
  };
}

function* skipFieldDefinitions(cursor: NetTraceCursor): Generator<void> {
  const remaining = [cursor.u32()];
  while (remaining.length > 0) {
    if (cursor.checkpoint()) yield;
    const depth = remaining.length - 1;
    if (remaining[depth] === 0) {
      remaining.pop();
      if (remaining.length > 0) yield* cursor.skipUtf16();
      continue;
    }
    remaining[depth]! -= 1;
    if (cursor.u32() === NESTED_OBJECT_TYPE_CODE) remaining.push(cursor.u32());
    else yield* cursor.skipUtf16();
  }
}

export function* readOpcode(
  cursor: NetTraceCursor,
): Generator<void, number | null> {
  yield* skipFieldDefinitions(cursor);
  let opcode: number | null = null;
  while (cursor.at < cursor.end) {
    const bytes = cursor.u32();
    const kind = cursor.u8();
    const at = cursor.skip(bytes, "metadata tag");
    if (kind === OPCODE_TAG && bytes >= 1) opcode = cursor.reading.u8(at);
    if (cursor.checkpoint()) yield;
  }
  return opcode;
}
