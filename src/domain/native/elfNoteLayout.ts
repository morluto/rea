import { createBinaryReaderCache } from "../binaryContainer.js";
import { truncatedElfRecord } from "../elfRecord.js";
import { err, ok } from "../result.js";
import { partitionPoint } from "../../kernel/partitionPoint.js";

export const ELF_NOTE_HEADER_BYTES = 12;
export type ElfNoteAlignment = 4 | 8;

export const elfNoteSectionStorage = (section: {
  readonly type: number;
  readonly compressed: boolean;
}): "not-note" | "compressed" | "uncompressed" =>
  section.type !== 7
    ? "not-note"
    : section.compressed
      ? "compressed"
      : "uncompressed";

export const elfNoteAlignment = (declared: number | bigint): ElfNoteAlignment =>
  declared === 8 || declared === 8n ? 8 : 4;

const littleEndianNoteReader = createBinaryReaderCache(true, "ELF note");
const bigEndianNoteReader = createBinaryReaderCache(false, "ELF note");

export const readElfNoteHeader = (
  bytes: Uint8Array,
  littleEndian: boolean,
  offset = 0,
  remaining = bytes.byteLength - offset,
) => {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.byteLength)
    return err({
      kind: "malformed" as const,
      message: "Invalid ELF note header offset",
    });
  if (!Number.isSafeInteger(remaining) || remaining < 0)
    return err({
      kind: "malformed" as const,
      message: "Invalid ELF note table length",
    });
  const availableBytes = Math.min(bytes.byteLength - offset, remaining);
  if (availableBytes < ELF_NOTE_HEADER_BYTES)
    return truncatedElfRecord("ELF note header is truncated", {
      availableBytes,
      requiredBytes: ELF_NOTE_HEADER_BYTES,
    });
  const reader = littleEndian
    ? littleEndianNoteReader(bytes)
    : bigEndianNoteReader(bytes);
  return ok({
    namesz: reader.u32(offset),
    descsz: reader.u32(offset + 4),
    type: reader.u32(offset + 8),
  });
};

export const readElfNoteFrame = (
  bytes: Uint8Array,
  littleEndian: boolean,
  alignment: ElfNoteAlignment,
  remaining: number,
  offset = 0,
) => {
  const header = readElfNoteHeader(bytes, littleEndian, offset, remaining);
  if (!header.ok) return header;
  const { namesz, descsz, type } = header.value;
  const endOfName = ELF_NOTE_HEADER_BYTES + namesz;
  const descriptor = Math.ceil(endOfName / alignment) * alignment;
  const endOfDescriptor = descriptor + descsz;
  const next = Math.ceil(endOfDescriptor / alignment) * alignment;
  const framing =
    endOfName > remaining
      ? "truncated-name"
      : endOfDescriptor > remaining
        ? "truncated-descriptor"
        : next > remaining
          ? "truncated-padding"
          : "complete";
  return ok({ namesz, descsz, type, descriptor, next, framing });
};

export const isElfNotePadding = (bytes: Uint8Array): boolean => {
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
};

export type ElfNoteSpan = { readonly offset: number; readonly size: number };

export const sortElfNoteSpans = <T extends ElfNoteSpan>(
  spans: readonly T[],
): T[] =>
  spans.filter(({ size }) => size > 0).toSorted((a, b) => a.offset - b.offset);

/**
 * Overlap queries over spans sorted once. A section table can hold hundreds of
 * thousands of headers, so a query must not rescan the spans.
 */
export const elfNoteSpanOverlapIndex = (spans: readonly ElfNoteSpan[]) => {
  const sorted: ElfNoteSpan[] = [];
  for (const span of sortElfNoteSpans(spans)) {
    const previous = sorted.at(-1);
    if (
      previous !== undefined &&
      span.offset <= previous.offset + previous.size
    )
      sorted[sorted.length - 1] = {
        offset: previous.offset,
        size: Math.max(
          previous.size,
          span.offset + span.size - previous.offset,
        ),
      };
    else sorted.push(span);
  }
  return ({ offset, size }: ElfNoteSpan): "none" | "covered" | "partial" => {
    if (size <= 0) return "none";
    const low = partitionPoint(
      sorted.length,
      (middle) => (sorted[middle]?.offset ?? 0) < offset + size,
    );
    const span = sorted[low - 1];
    if (span === undefined || span.offset + span.size <= offset) return "none";
    return span.offset <= offset && span.offset + span.size >= offset + size
      ? "covered"
      : "partial";
  };
};
