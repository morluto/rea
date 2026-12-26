import {
  BinaryFormatFailure,
  type BinaryReader,
} from "../../domain/binaryContainer.js";
import { yieldDue, yieldToCaller } from "./MachoUnwindYield.js";

const SUPPORTED_VERSION = 1;
const HEADER_BYTES = 28;
export const UNWIND_WORD_BYTES = 4;
const INDEX_ENTRY_BYTES = 12;
const LSDA_ENTRY_BYTES = 8;

export interface UnwindArray {
  readonly offset: number;
  readonly count: number;
}

export interface UnwindInfoHeader {
  readonly version: number;
  readonly commonEncodings: UnwindArray;
  readonly personalities: UnwindArray;
  readonly index: UnwindArray;
  readonly lsda: UnwindArray;
}

export interface UnwindIndexEntry {
  readonly functionOffset: number;
  readonly pageOffset: number;
  readonly lsdaOffset: number;
}

export interface UnwindExtent {
  readonly start: number;
  readonly end: number;
}

export const malformedUnwind = (field: string, detail: string): never => {
  throw new BinaryFormatFailure("malformed", detail, {
    format: "macho",
    field,
  });
};

export const requireUnwindArray = (
  sectionBytes: number,
  array: UnwindArray,
  width: number,
  field: string,
): void => {
  if (array.offset + array.count * width > sectionBytes)
    malformedUnwind(
      field,
      `__unwind_info ${field} (${String(array.count)} entries at section offset ${String(array.offset)}) leaves the ${String(sectionBytes)}-byte section`,
    );
};

export const readUnwindIndexEntry = (
  section: BinaryReader,
  index: UnwindArray,
  at: number,
): UnwindIndexEntry => {
  const offset = index.offset + at * INDEX_ENTRY_BYTES;
  return {
    functionOffset: section.u32(offset),
    pageOffset: section.u32(offset + 4),
    lsdaOffset: section.u32(offset + 8),
  };
};

const readLsdaArray = async (
  section: BinaryReader,
  index: UnwindArray,
  signal: AbortSignal | undefined,
): Promise<UnwindArray> => {
  const start = readUnwindIndexEntry(section, index, 0).lsdaOffset;
  let previous = start;
  for (let at = 1; at < index.count; at += 1) {
    if (yieldDue(at)) await yieldToCaller(signal);
    const { lsdaOffset } = readUnwindIndexEntry(section, index, at);
    if (lsdaOffset < previous || (lsdaOffset - previous) % LSDA_ENTRY_BYTES)
      malformedUnwind(
        "LSDA index",
        `__unwind_info first-level entry ${String(at)} places its LSDA index at section offset ${String(lsdaOffset)}, which is not a whole number of entries after ${String(previous)}`,
      );
    previous = lsdaOffset;
  }
  const lsda = {
    offset: start,
    count: (previous - start) / LSDA_ENTRY_BYTES,
  };
  requireUnwindArray(
    section.bytes.length,
    lsda,
    LSDA_ENTRY_BYTES,
    "LSDA index",
  );
  return lsda;
};

export const readUnwindInfoHeader = async (
  section: BinaryReader,
  signal?: AbortSignal,
): Promise<UnwindInfoHeader> => {
  const available = section.bytes.length;
  if (available < HEADER_BYTES)
    throw new BinaryFormatFailure(
      "truncated",
      `__unwind_info holds ${String(available)} bytes, fewer than its ${String(HEADER_BYTES)}-byte header`,
      {
        format: "macho",
        field: "unwind_info header",
        extent: { availableBytes: available, requiredBytes: HEADER_BYTES },
      },
    );
  const version = section.u32(0);
  if (version !== SUPPORTED_VERSION)
    throw new BinaryFormatFailure(
      "unsupported",
      `__unwind_info version ${String(version)} is not supported; only version ${String(SUPPORTED_VERSION)} is decoded`,
      { format: "macho", field: "version", undecodedContent: true },
    );
  const array = (at: number): UnwindArray => ({
    offset: section.u32(at),
    count: section.u32(at + 4),
  });
  const commonEncodings = array(4);
  const personalities = array(12);
  const index = array(20);
  requireUnwindArray(
    available,
    commonEncodings,
    UNWIND_WORD_BYTES,
    "common encodings",
  );
  requireUnwindArray(
    available,
    personalities,
    UNWIND_WORD_BYTES,
    "personalities",
  );
  requireUnwindArray(available, index, INDEX_ENTRY_BYTES, "first-level index");
  if (index.count === 0)
    malformedUnwind(
      "first-level index",
      "__unwind_info first-level index has no sentinel entry",
    );
  return {
    version,
    commonEncodings,
    personalities,
    index,
    lsda: await readLsdaArray(section, index, signal),
  };
};

export const readUnwindWords = (
  section: BinaryReader,
  array: UnwindArray,
  limit: number,
): number[] => {
  const values: number[] = [];
  for (let at = 0; at < Math.min(array.count, limit); at += 1)
    values.push(section.u32(array.offset + at * UNWIND_WORD_BYTES));
  return values;
};

export const readUnwindLsdaEntry = (
  section: BinaryReader,
  lsda: UnwindArray,
  at: number,
): { readonly functionOffset: number; readonly lsdaOffset: number } => {
  const offset = lsda.offset + at * LSDA_ENTRY_BYTES;
  return {
    functionOffset: section.u32(offset),
    lsdaOffset: section.u32(offset + 4),
  };
};

export const unwindLsdaSlice = (
  lsda: UnwindArray,
  entry: UnwindIndexEntry,
  next: UnwindIndexEntry,
): { readonly from: number; readonly to: number } => ({
  from: (entry.lsdaOffset - lsda.offset) / LSDA_ENTRY_BYTES,
  to: (next.lsdaOffset - lsda.offset) / LSDA_ENTRY_BYTES,
});

export const unwindArrayExtent = (
  array: UnwindArray,
  width: number,
): UnwindExtent => ({
  start: array.offset,
  end: array.offset + array.count * width,
});

export const unwindHeaderExtents = (
  header: UnwindInfoHeader,
): readonly UnwindExtent[] => [
  { start: 0, end: HEADER_BYTES },
  unwindArrayExtent(header.commonEncodings, UNWIND_WORD_BYTES),
  unwindArrayExtent(header.personalities, UNWIND_WORD_BYTES),
  unwindArrayExtent(header.index, INDEX_ENTRY_BYTES),
  unwindArrayExtent(header.lsda, LSDA_ENTRY_BYTES),
];
