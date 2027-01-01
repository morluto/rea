import { isPrintableAsciiByte } from "../printableAscii.js";
import { hexBytes } from "../../kernel/byteToHex.js";
import type { HexRecordsMetadata } from "../formatMetadata/firmwareMetadata.js";
import { err, ok, type Result } from "../result.js";
import {
  mergeArenaRuns,
  type ArenaRun,
  type RunConflict,
} from "./addressRuns.js";
import {
  regionFileSizeLimit,
  type RegionDecodeFailure,
  type RegionDecoder,
} from "./regionDecoder.js";
import {
  COLON,
  CR,
  LETTER_S,
  LF,
  SREC_DATA_LIMITS,
  SREC_WIDTH_OF,
  hex,
  maxLineChars,
  parseRecord,
  readBigEndian,
  trimTrailingBlanks,
  type HexRecord,
  type HexRecordEncoding,
} from "./hexRecordSyntax.js";

export const HEX_RECORD_MAX_FILE_BYTES = 128 * 1024 * 1024;
export const HEX_RECORD_MAX_RUNS = 65_536;

export const HEX_RECORD_ENCODING_LABELS: Readonly<
  Record<HexRecordEncoding, string>
> = { "intel-hex": "Intel HEX", srec: "S-record" };

export interface HexRecordRegion {
  readonly start: number;
  readonly end: number;
  readonly bytes: Uint8Array;
  readonly recordCount: number;
  readonly firstLine: number;
  readonly lastLine: number;
}

export interface HexRecordImage {
  readonly metadata: HexRecordsMetadata;
  readonly regions: readonly HexRecordRegion[];
  readonly terminated: boolean;
  readonly trailingLine: number | null;
  readonly limitations: readonly string[];
}

interface DeclaredValue<Value> {
  readonly value: Value;
  readonly line: number;
}

export const detectHexRecordEncoding = (
  prefix: Uint8Array,
): HexRecordEncoding | undefined => {
  const encoding =
    prefix[0] === COLON ? "intel-hex" : prefix[0] === LETTER_S ? "srec" : null;
  if (encoding === null) return undefined;
  const max = maxLineChars(encoding);
  const window = prefix.subarray(0, max + 2);
  const lf = window.indexOf(LF);
  const cr = window.indexOf(CR);
  let length: number;
  if (cr >= 0 && (lf < 0 || cr < lf)) {
    length = cr;
  } else if (lf >= 0) {
    length = lf;
    if (length > 0 && window[length - 1] === CR) length -= 1;
  } else {
    length = window.length;
  }
  if (length > max) return undefined;
  const line = window.subarray(0, trimTrailingBlanks(window, length));
  return parseRecord(encoding, line).ok ? encoding : undefined;
};

export const createHexRecordDecoder = (
  encoding: HexRecordEncoding,
  fileBytes: number,
): Result<RegionDecoder<HexRecordImage>, RegionDecodeFailure> =>
  regionFileSizeLimit(fileBytes, HEX_RECORD_MAX_FILE_BYTES) ??
  ok(new StreamingHexRecordDecoder(encoding, fileBytes));

const formatFailure = (line: number, detail: string): RegionDecodeFailure => ({
  kind: "malformed",
  message: `line ${String(line)}: ${detail}`,
});

const isBlankByte = (byte: number): boolean =>
  byte === 0x20 || byte === 0x09 || byte === CR;

class StreamingHexRecordDecoder implements RegionDecoder<HexRecordImage> {
  readonly #encoding: HexRecordEncoding;
  readonly #line: Uint8Array;
  readonly #scratch: Uint8Array;
  readonly #runs: ArenaRun[] = [];
  #arena: Uint8Array;
  #arenaWriteOffset = 0;
  #lineLength = 0;
  #lineNumber = 0;
  #recordCount = 0;
  #dataRecordCount = 0;
  #termination: DeclaredValue<string> | undefined;
  #base = 0;
  #baseRecord: "02" | "04" | undefined;
  #segmentRecords = false;
  #linearRecords = false;
  #start: (DeclaredValue<number> & { readonly record: string }) | undefined;
  #startSegment: DeclaredValue<readonly [number, number]> | undefined;
  #header: DeclaredValue<Uint8Array> | undefined;
  #declaredCount: DeclaredValue<number> | undefined;
  #trailingLine: number | undefined;
  #pendingCr = false;
  readonly #dataTypes = new Set<string>();

  constructor(encoding: HexRecordEncoding, fileBytes: number) {
    this.#encoding = encoding;
    const maxChars = maxLineChars(encoding);
    this.#line = new Uint8Array(maxChars + 1);
    this.#scratch = new Uint8Array(Math.ceil(maxChars / 2));
    this.#arena = new Uint8Array(Math.floor(fileBytes / 2));
  }

  write(chunk: Uint8Array): Result<void, RegionDecodeFailure> {
    let from = 0;
    if (this.#pendingCr) {
      this.#pendingCr = false;
      if (chunk.length === 0) return ok(undefined);
      if (chunk[0] === LF) {
        const ended = this.#endLine(true);
        if (!ended.ok) return ended;
        from = 1;
      } else {
        const ended = this.#endLine(true);
        if (!ended.ok) return ended;
      }
    }
    while (from < chunk.length) {
      let terminator = -1;
      let terminatorLength = 1;
      for (let index = from; index < chunk.length; index += 1) {
        const byte = chunk[index]!;
        if (byte === LF) {
          terminator = index;
          terminatorLength = 1;
          break;
        }
        if (byte === CR) {
          if (index + 1 < chunk.length && chunk[index + 1] === LF) {
            terminator = index;
            terminatorLength = 2;
            break;
          }
          if (index + 1 < chunk.length) {
            terminator = index;
            terminatorLength = 1;
            break;
          }
          const piece = chunk.subarray(from, index);
          if (this.#termination !== undefined) {
            if (this.#trailingLine === undefined && !piece.every(isBlankByte))
              this.#trailingLine = this.#lineNumber + 1;
          } else {
            if (this.#lineLength + piece.length > this.#line.length)
              return err(this.#overlong(this.#lineNumber + 1));
            this.#line.set(piece, this.#lineLength);
          }
          this.#lineLength += piece.length;
          this.#pendingCr = true;
          return ok(undefined);
        }
      }
      if (terminator < 0) {
        const piece = chunk.subarray(from);
        if (this.#termination !== undefined) {
          if (this.#trailingLine === undefined && !piece.every(isBlankByte))
            this.#trailingLine = this.#lineNumber + 1;
        } else {
          if (this.#lineLength + piece.length > this.#line.length)
            return err(this.#overlong(this.#lineNumber + 1));
          this.#line.set(piece, this.#lineLength);
        }
        this.#lineLength += piece.length;
        break;
      }
      const piece = chunk.subarray(from, terminator);
      if (this.#termination !== undefined) {
        if (this.#trailingLine === undefined && !piece.every(isBlankByte))
          this.#trailingLine = this.#lineNumber + 1;
      } else {
        if (this.#lineLength + piece.length > this.#line.length)
          return err(this.#overlong(this.#lineNumber + 1));
        this.#line.set(piece, this.#lineLength);
      }
      this.#lineLength += piece.length;
      const ended = this.#endLine(true);
      if (!ended.ok) return ended;
      from = terminator + terminatorLength;
    }
    return ok(undefined);
  }

  finish(): Result<HexRecordImage, RegionDecodeFailure> {
    if (this.#pendingCr) {
      this.#pendingCr = false;
      const ended = this.#endLine(true);
      if (!ended.ok) return ended;
    } else if (this.#lineLength > 0) {
      const ended = this.#endLine(false);
      if (!ended.ok) return ended;
    }
    const merged = mergeArenaRuns(this.#runs, this.#arena);
    this.#arena = new Uint8Array(0);
    if (!merged.ok) return err(conflict(merged.error));
    const { ranges, duplicateBytes } = merged.value;
    const regions = ranges.map((range) => ({
      start: range.start,
      end: range.end,
      bytes: range.bytes,
      recordCount: range.sourceCount,
      firstLine: range.firstSource,
      lastLine: range.lastSource,
    }));
    return ok({
      metadata: this.#metadata(regions, duplicateBytes),
      regions,
      terminated: this.#termination !== undefined,
      trailingLine: this.#trailingLine ?? null,
      limitations: this.#limitations(),
    });
  }

  #overlong(line: number): RegionDecodeFailure {
    return formatFailure(
      line,
      `line exceeds the ${String(maxLineChars(this.#encoding))}-character ${HEX_RECORD_ENCODING_LABELS[this.#encoding]} maximum`,
    );
  }

  #endLine(lfTerminated: boolean): Result<void, RegionDecodeFailure> {
    this.#lineNumber += 1;
    let length = this.#lineLength;
    this.#lineLength = 0;
    if (this.#termination !== undefined) return ok(undefined);
    if (lfTerminated && this.#line[length - 1] === CR) length -= 1;
    if (length > maxLineChars(this.#encoding))
      return err(this.#overlong(this.#lineNumber));
    length = trimTrailingBlanks(this.#line, length);
    if (length === 0) return ok(undefined);
    const parsed = parseRecord(
      this.#encoding,
      this.#line.subarray(0, length),
      this.#scratch,
      !lfTerminated,
    );
    if (!parsed.ok)
      return err({
        kind: parsed.error.kind,
        message: `line ${String(this.#lineNumber)}: ${parsed.error.detail}`,
      });

    this.#recordCount += 1;
    return this.#encoding === "intel-hex"
      ? this.#applyIntel(parsed.value)
      : this.#applySrec(parsed.value);
  }

  #invalidRecord(detail: string): Result<never, RegionDecodeFailure> {
    return err(formatFailure(this.#lineNumber, detail));
  }

  #applyIntel(record: HexRecord): Result<void, RegionDecodeFailure> {
    switch (record.type) {
      case "00":
        return this.#intelData(record);
      case "01":
        this.#termination = { value: record.type, line: this.#lineNumber };
        return ok(undefined);
      case "02":
      case "04": {
        const value = readBigEndian(record.data);
        this.#segmentRecords ||= record.type === "02";
        this.#linearRecords ||= record.type === "04";
        this.#baseRecord = record.type;
        this.#base = record.type === "02" ? value * 16 : value * 0x1_0000;
        return ok(undefined);
      }
      case "03": {
        const value = readBigEndian(record.data);
        return this.#declareStartSegment([value >>> 16, value & 0xffff]);
      }
      default: {
        const value = readBigEndian(record.data);
        this.#linearRecords = true;
        return this.#declareStart(value, record.type);
      }
    }
  }

  #intelData({ address, data }: HexRecord): Result<void, RegionDecodeFailure> {
    this.#dataRecordCount += 1;
    const start = this.#base + address;
    if (this.#baseRecord === "04") {
      const beforeWrap = 0x1_0000_0000 - start;
      if (data.length <= beforeWrap) return this.#addData(start, data);
      const first = this.#addData(start, data.subarray(0, beforeWrap));
      return first.ok ? this.#addData(0, data.subarray(beforeWrap)) : first;
    }
    if (address + data.length > 0x1_0000)
      return this.#invalidRecord(
        `data at offset 0x${hex(address, 4)} with ${String(data.length)} bytes wraps past 0xffff; producers disagree on the wrapped address`,
      );
    if (this.#baseRecord === "02" && start + data.length - 1 > 0xf_ffff)
      return this.#invalidRecord(
        `I16HEX data at 0x${hex(start, 8)} with ${String(data.length)} bytes exceeds the 20-bit address 0xfffff`,
      );
    return this.#addData(start, data);
  }

  #applySrec(record: HexRecord): Result<void, RegionDecodeFailure> {
    switch (record.type) {
      case "S0":
        if (this.#header !== undefined)
          return this.#invalidRecord(
            `second S0 header record; the first is at line ${String(this.#header.line)}`,
          );
        this.#header = { value: record.data.slice(), line: this.#lineNumber };
        return ok(undefined);
      case "S1":
      case "S2":
      case "S3":
        return this.#srecData(record);
      case "S5":
      case "S6":
        if (record.address !== this.#dataRecordCount)
          return this.#invalidRecord(
            `record type ${record.type} declares ${String(record.address)} data records, but ${String(this.#dataRecordCount)} precede it`,
          );
        this.#declaredCount = { value: record.address, line: this.#lineNumber };
        return ok(undefined);
      default:
        this.#termination = { value: record.type, line: this.#lineNumber };
        return this.#declareStart(record.address, record.type);
    }
  }

  #srecData({
    type,
    address,
    data,
  }: HexRecord): Result<void, RegionDecodeFailure> {
    this.#dataRecordCount += 1;
    this.#dataTypes.add(type);
    const limit = SREC_DATA_LIMITS[type] ?? 0;
    if (address + data.length - 1 > limit)
      return this.#invalidRecord(
        `record type ${type} data at 0x${hex(address, 8)} with ${String(data.length)} bytes crosses 0x${hex(limit, 2)}`,
      );
    return this.#addData(address, data);
  }

  #declareStart(
    value: number,
    record: string,
  ): Result<void, RegionDecodeFailure> {
    const existing = this.#start;
    if (existing !== undefined && existing.value !== value)
      return this.#invalidRecord(
        `start address 0x${hex(value, 8)} conflicts with 0x${hex(existing.value, 8)} declared at line ${String(existing.line)}`,
      );
    this.#start ??= { value, line: this.#lineNumber, record };
    return ok(undefined);
  }

  #declareStartSegment(
    value: readonly [number, number],
  ): Result<void, RegionDecodeFailure> {
    this.#segmentRecords = true;
    const existing = this.#startSegment;
    if (
      existing !== undefined &&
      (existing.value[0] !== value[0] || existing.value[1] !== value[1])
    )
      return this.#invalidRecord(
        `start segment 0x${hex(value[0], 4)}:0x${hex(value[1], 4)} conflicts with 0x${hex(existing.value[0], 4)}:0x${hex(existing.value[1], 4)} declared at line ${String(existing.line)}`,
      );
    this.#startSegment ??= { value, line: this.#lineNumber };
    return ok(undefined);
  }

  #addData(
    address: number,
    data: Uint8Array,
  ): Result<void, RegionDecodeFailure> {
    if (data.length === 0) return ok(undefined);
    if (this.#arenaWriteOffset + data.length > this.#arena.length)
      return err({
        kind: "limit",
        boundary: "file-size",
        message: `line ${String(this.#lineNumber)}: decoded bytes exceed half of the admitted file size`,
      });
    const run = this.#runs.at(-1);
    if (run !== undefined && run.address + run.length === address) {
      run.length += data.length;
      run.sourceCount += 1;
      run.lastSource = this.#lineNumber;
    } else {
      if (this.#runs.length >= HEX_RECORD_MAX_RUNS)
        return err({
          kind: "limit",
          boundary: "capacity",
          message: `line ${String(this.#lineNumber)}: data starts more than ${String(HEX_RECORD_MAX_RUNS)} address-discontiguous record runs`,
        });
      this.#runs.push({
        address,
        offset: this.#arenaWriteOffset,
        length: data.length,
        sourceCount: 1,
        firstSource: this.#lineNumber,
        lastSource: this.#lineNumber,
      });
    }
    this.#arena.set(data, this.#arenaWriteOffset);
    this.#arenaWriteOffset += data.length;
    return ok(undefined);
  }

  #variant(): HexRecordsMetadata["variant"] {
    if (this.#encoding === "intel-hex") {
      if (this.#segmentRecords && this.#linearRecords) return "mixed";
      if (this.#linearRecords) return "I32HEX";
      return this.#segmentRecords ? "I16HEX" : "I8HEX";
    }
    if (this.#dataTypes.size > 1) return "mixed";
    const [dataType] = this.#dataTypes;
    const type = dataType ?? this.#termination?.value;
    return type === undefined ? null : (SREC_WIDTH_OF[type] ?? null);
  }

  #limitations(): string[] {
    const limitations: string[] = [];
    const count = this.#declaredCount;
    if (count !== undefined && count.value < this.#dataRecordCount)
      limitations.push(
        `S-record line ${String(count.line)}: the final count covers ${String(count.value)} of ${String(this.#dataRecordCount)} data records. Data after the count is retained.`,
      );
    if (this.#termination !== undefined && this.#trailingLine !== undefined)
      limitations.push(
        `The termination record at line ${String(this.#termination.line)} ends the ${HEX_RECORD_ENCODING_LABELS[this.#encoding]} image. Content from line ${String(this.#trailingLine)} on was not read as records.`,
      );
    const termination = this.#termination?.value;
    if (termination === undefined) {
      const label = HEX_RECORD_ENCODING_LABELS[this.#encoding];
      limitations.push(
        `${label} has no termination record; the file may be truncated.`,
      );
    } else if (this.#encoding === "srec") {
      const mismatched = [...this.#dataTypes].filter(
        (type) => SREC_WIDTH_OF[type] !== SREC_WIDTH_OF[termination],
      );
      if (mismatched.length > 0)
        limitations.push(
          `S-record termination ${termination} does not match the address width of ${mismatched.sort().join(", ")} data records.`,
        );
    }
    return limitations;
  }

  #metadata(
    regions: readonly HexRecordRegion[],
    duplicateBytes: number,
  ): HexRecordsMetadata {
    const header = this.#header?.value;
    const declaredStart = this.#start;
    return {
      kind: "hex-records",
      encoding: this.#encoding,
      variant: this.#variant(),
      line_count: this.#lineNumber,
      record_count: this.#recordCount,
      data_record_count: this.#dataRecordCount,
      data_bytes: regions.reduce((sum, region) => sum + region.bytes.length, 0),
      duplicate_bytes: duplicateBytes,
      region_count: regions.length,
      lowest_address: regions[0]?.start ?? null,
      highest_address: regions.at(-1)?.end ?? null,
      termination: this.#termination === undefined ? "absent" : "present",
      start_address: declaredStart?.value ?? null,
      start_address_record: startRecord(declaredStart?.record),
      start_segment_cs: this.#startSegment?.value[0] ?? null,
      start_segment_ip: this.#startSegment?.value[1] ?? null,
      header_hex: header === undefined ? null : hexBytes(header),
      header_text:
        header?.every(isPrintableAsciiByte) === true
          ? String.fromCharCode(...header)
          : null,
      declared_data_record_count: this.#declaredCount?.value ?? null,
    };
  }
}

const startRecord = (
  record: string | undefined,
): HexRecordsMetadata["start_address_record"] =>
  record === "05" || record === "S7" || record === "S8" || record === "S9"
    ? record
    : null;

const lineSpan = (run: ArenaRun): string =>
  run.firstSource === run.lastSource
    ? `line ${String(run.firstSource)}`
    : `lines ${String(run.firstSource)}-${String(run.lastSource)}`;

const conflict = ({
  address,
  writer,
  run,
  existing,
  incoming,
}: RunConflict<ArenaRun>): RegionDecodeFailure => ({
  kind: "malformed",
  message: `address 0x${hex(address, 8)} written with different values at ${lineSpan(writer)} (0x${hex(existing, 2)}) and ${lineSpan(run)} (0x${hex(incoming, 2)})`,
});
