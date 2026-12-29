import type { BinaryReader } from "../../domain/binaryContainer.js";
import {
  malformedUnwind,
  requireUnwindArray,
  unwindArrayExtent,
  UNWIND_WORD_BYTES,
  type UnwindArray,
  type UnwindExtent,
} from "./MachoUnwindInfo.js";

const PAGE_KIND_REGULAR = 2;
const PAGE_KIND_COMPRESSED = 3;
const REGULAR_PAGE_HEADER_BYTES = 8;
const COMPRESSED_PAGE_HEADER_BYTES = 12;
const REGULAR_ENTRY_BYTES = 8;
const COMPRESSED_ENTRY_BYTES = 4;
const COMPRESSED_FUNCTION_OFFSET_MASK = 0x00ffffff;
const COMPRESSED_ENCODING_SHIFT = 24;

export interface UnwindPageLayout {
  readonly kind: "regular" | "compressed";
  readonly rawKind: number;
  readonly headerBytes: number;
  readonly entries: UnwindArray;
  readonly encodings: UnwindArray;
}

export type UnwindPage =
  | UnwindPageLayout
  | { readonly kind: "unknown"; readonly rawKind: number }
  | { readonly kind: "missing" };

export interface UnwindEntry {
  readonly functionOffset: number;
  readonly encoding: number | null;
}

const requirePage = (
  sectionBytes: number,
  offset: number,
  headerBytes: number,
): void => {
  if (offset + headerBytes > sectionBytes)
    malformedUnwind(
      "second-level page",
      `__unwind_info second-level page at section offset ${String(offset)} leaves the ${String(sectionBytes)}-byte section`,
    );
};

export const readUnwindPage = (
  section: BinaryReader,
  offset: number,
): UnwindPage => {
  if (offset === 0) return { kind: "missing" };
  const available = section.bytes.length;
  requirePage(available, offset, UNWIND_WORD_BYTES);
  const rawKind = section.u32(offset);
  if (rawKind !== PAGE_KIND_REGULAR && rawKind !== PAGE_KIND_COMPRESSED)
    return { kind: "unknown", rawKind };
  const compressed = rawKind === PAGE_KIND_COMPRESSED;
  const headerBytes = compressed
    ? COMPRESSED_PAGE_HEADER_BYTES
    : REGULAR_PAGE_HEADER_BYTES;
  requirePage(available, offset, headerBytes);
  const entries = {
    offset: offset + section.u16(offset + 4),
    count: section.u16(offset + 6),
  };
  const encodings = compressed
    ? {
        offset: offset + section.u16(offset + 8),
        count: section.u16(offset + 10),
      }
    : { offset: offset + headerBytes, count: 0 };
  requireUnwindArray(
    available,
    entries,
    compressed ? COMPRESSED_ENTRY_BYTES : REGULAR_ENTRY_BYTES,
    "second-level page entries",
  );
  requireUnwindArray(
    available,
    encodings,
    UNWIND_WORD_BYTES,
    "second-level page encodings",
  );
  return {
    kind: compressed ? "compressed" : "regular",
    rawKind,
    headerBytes,
    entries,
    encodings,
  };
};

export const readUnwindEntry = (
  section: BinaryReader,
  {
    common,
    base,
    page,
    at,
  }: {
    readonly common: UnwindArray;
    readonly base: number;
    readonly page: UnwindPageLayout;
    readonly at: number;
  },
): UnwindEntry => {
  if (page.kind === "regular") {
    const offset = page.entries.offset + at * REGULAR_ENTRY_BYTES;
    return {
      functionOffset: section.u32(offset),
      encoding: section.u32(offset + 4),
    };
  }
  const word = section.u32(page.entries.offset + at * COMPRESSED_ENTRY_BYTES);
  const slot = word >>> COMPRESSED_ENCODING_SHIFT;
  const pageSlot = slot - common.count;
  return {
    functionOffset: base + (word & COMPRESSED_FUNCTION_OFFSET_MASK),
    encoding:
      pageSlot < 0
        ? section.u32(common.offset + slot * UNWIND_WORD_BYTES)
        : pageSlot < page.encodings.count
          ? section.u32(page.encodings.offset + pageSlot * UNWIND_WORD_BYTES)
          : null,
  };
};

const entriesExtent = (page: UnwindPageLayout): UnwindExtent =>
  unwindArrayExtent(
    page.entries,
    page.kind === "regular" ? REGULAR_ENTRY_BYTES : COMPRESSED_ENTRY_BYTES,
  );

const intersects = (left: UnwindExtent, right: UnwindExtent): boolean =>
  left.start < left.end &&
  right.start < right.end &&
  left.start < right.end &&
  right.start < left.end;

export const unwindPageArraysOverlap = (
  offset: number,
  page: UnwindPageLayout,
): boolean => {
  const header = { start: offset, end: offset + page.headerBytes };
  const entries = entriesExtent(page);
  const encodings = unwindArrayExtent(page.encodings, UNWIND_WORD_BYTES);
  return (
    intersects(header, entries) ||
    intersects(header, encodings) ||
    intersects(entries, encodings)
  );
};

export const unwindPageExtent = (
  offset: number,
  page: UnwindPageLayout,
): UnwindExtent => ({
  start: offset,
  end: Math.max(
    offset + page.headerBytes,
    page.entries.count === 0 ? 0 : entriesExtent(page).end,
    page.encodings.count === 0
      ? 0
      : unwindArrayExtent(page.encodings, UNWIND_WORD_BYTES).end,
  ),
});
