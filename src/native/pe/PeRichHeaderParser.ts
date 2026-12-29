import { setImmediate } from "node:timers/promises";
import { assertArtifactReadActive } from "../../resources/index.js";
import {
  PE_RICH_HEADER_ABSENT_LIMITATION,
  PE_RICH_HEADER_ENTRY_BYTES,
  PE_RICH_HEADER_FOOTER_BYTES,
  PE_RICH_HEADER_LIMITATIONS,
  PE_RICH_HEADER_START_BYTES,
  type InspectPeRichHeaderInput,
  type PeRichHeader,
  type PeRichHeaderEntry,
  type PeRichHeaderRecord,
} from "../../domain/native/peRichHeader.js";
import {
  BinaryFormatFailure,
  BinaryReader,
  BinaryResourceFailure,
} from "../../domain/binaryContainer.js";
import type { PrefixedByteSource } from "../../domain/byteSource.js";
import { readPeImageFromReader } from "../../domain/native/peImage.js";

export const PE_RICH_HEADER_ENTRY_ALLOWANCE = "entries";

const DOS_HEADER_BYTES = 0x40;
const E_LFANEW_OFFSET = 0x3c;
const RICH = 0x68636952;
const DANS = 0x536e6144;
const BYTES_PER_YIELD = 1 << 20;

const rotateLeft = (value: number, shift: number): number => {
  const bits = shift & 31;
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
};

const pause = async (signal: AbortSignal | undefined): Promise<void> => {
  await setImmediate();
  assertArtifactReadActive(signal);
};

const lastAlignedDword = async (
  reader: BinaryReader,
  from: number,
  value: number,
  signal: AbortSignal | undefined,
): Promise<number | null> => {
  let scanned = 0;
  for (let at = from - (from % 4); at >= DOS_HEADER_BYTES; at -= 4) {
    if (reader.u32(at) === value) return at;
    scanned += 4;
    if (scanned % BYTES_PER_YIELD === 0) await pause(signal);
  }
  return null;
};

const footerOffset = (
  reader: BinaryReader,
  peOffset: number,
  signal: AbortSignal | undefined,
): Promise<number | null> => {
  const last = peOffset - PE_RICH_HEADER_FOOTER_BYTES;
  return last < DOS_HEADER_BYTES
    ? Promise.resolve(null)
    : lastAlignedDword(reader, last, RICH, signal);
};

const startOffset = (
  reader: BinaryReader,
  footer: number,
  key: number,
  signal: AbortSignal | undefined,
): Promise<number | null> =>
  lastAlignedDword(
    reader,
    footer - PE_RICH_HEADER_START_BYTES,
    (DANS ^ key) >>> 0,
    signal,
  );

const richChecksum = async (
  bytes: Buffer,
  start: number,
  entries: readonly PeRichHeaderEntry[],
  signal: AbortSignal | undefined,
): Promise<number> => {
  let checksum = start;
  for (let at = 0; at < start; at++) {
    if (at >= E_LFANEW_OFFSET && at < DOS_HEADER_BYTES) continue;
    checksum = (checksum + rotateLeft(bytes[at]!, at)) >>> 0;
    if ((at + 1) % BYTES_PER_YIELD === 0) await pause(signal);
  }
  for (const { product_id, build, count } of entries)
    checksum =
      (checksum + rotateLeft(((product_id << 16) | build) >>> 0, count)) >>> 0;
  return checksum;
};

const onlyZeros = async (
  bytes: Buffer,
  from: number,
  to: number,
  signal: AbortSignal | undefined,
): Promise<boolean> => {
  for (let at = from; at < to; at++) {
    if (bytes[at] !== 0) return false;
    if ((at + 1 - from) % BYTES_PER_YIELD === 0) await pause(signal);
  }
  return true;
};

const richRecord = async (
  reader: BinaryReader,
  peOffset: number,
  input: InspectPeRichHeaderInput,
  signal: AbortSignal | undefined,
): Promise<PeRichHeaderRecord> => {
  const footer = await footerOffset(reader, peOffset, signal);
  if (
    footer === null ||
    !(await onlyZeros(
      reader.bytes,
      footer + PE_RICH_HEADER_FOOTER_BYTES,
      peOffset,
      signal,
    ))
  )
    return { state: "absent" };
  const key = reader.u32(footer + 4);
  const footerLocation = { offset: footer, bytes: PE_RICH_HEADER_FOOTER_BYTES };
  const start = await startOffset(reader, footer, key, signal);
  if (start === null)
    return {
      state: "malformed",
      reason: "start_marker_missing",
      footer_location: footerLocation,
      key,
    };
  const span = footer - start - PE_RICH_HEADER_START_BYTES;
  if (span % PE_RICH_HEADER_ENTRY_BYTES !== 0)
    return {
      state: "malformed",
      reason: "partial_entry",
      footer_location: footerLocation,
      key,
    };
  const count = span / PE_RICH_HEADER_ENTRY_BYTES;
  if (count > input.max_entries)
    throw new BinaryResourceFailure(
      "structure",
      input.max_entries,
      `PE Rich header holds ${String(count)} entries, over the ${String(input.max_entries)}-entry budget.`,
      PE_RICH_HEADER_ENTRY_ALLOWANCE,
      "entries",
      count,
    );
  const decode = (at: number): number => (reader.u32(at) ^ key) >>> 0;
  const entries: PeRichHeaderEntry[] = [];
  for (
    let at = start + PE_RICH_HEADER_START_BYTES;
    at < footer;
    at += PE_RICH_HEADER_ENTRY_BYTES
  ) {
    const compId = decode(at);
    entries.push({
      product_id: compId >>> 16,
      build: compId & 0xffff,
      count: decode(at + 4),
    });
  }
  const computed = await richChecksum(reader.bytes, start, entries, signal);
  return {
    state: "present",
    location: {
      offset: start,
      bytes: footer + PE_RICH_HEADER_FOOTER_BYTES - start,
    },
    footer_location: footerLocation,
    key,
    checksum: { computed, matches: computed === key },
    padding: [decode(start + 4), decode(start + 8), decode(start + 12)],
    entries,
  };
};

export const parsePeRichHeaderFromHandle = async (
  source: PrefixedByteSource,
  artifact: PeRichHeader["artifact"],
  input: InspectPeRichHeaderInput,
  signal?: AbortSignal,
): Promise<PeRichHeader> => {
  assertArtifactReadActive(signal);
  const image = await readPeImageFromReader(source, "headers");
  assertArtifactReadActive(signal);
  const peOffset = image.pe_optional_header_file_offset - 24;
  let record: PeRichHeaderRecord;
  if (peOffset < DOS_HEADER_BYTES + PE_RICH_HEADER_FOOTER_BYTES) {
    record = { state: "absent" };
  } else {
    let headerBytes: Buffer;
    if (peOffset <= source.prefix.length) {
      headerBytes = source.prefix.subarray(0, peOffset);
    } else {
      headerBytes = await source.readRange(0, peOffset);
      if (headerBytes.length < peOffset)
        throw new BinaryFormatFailure(
          "truncated",
          "PE DOS stub or Rich header range exceeds the artifact size",
        );
    }
    assertArtifactReadActive(signal);
    record = await richRecord(
      new BinaryReader(headerBytes, true, "pe"),
      peOffset,
      input,
      signal,
    );
  }
  return {
    artifact,
    format: image.bits === 64 ? "pe32-plus" : "pe32",
    machine: image.pe_machine,
    pe_header_offset: peOffset,
    rich_header: record,
    limitations:
      record.state === "absent"
        ? [...PE_RICH_HEADER_LIMITATIONS, PE_RICH_HEADER_ABSENT_LIMITATION]
        : [...PE_RICH_HEADER_LIMITATIONS],
  };
};
