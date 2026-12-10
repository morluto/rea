import type { FileHandle } from "node:fs/promises";

import { BinaryReader } from "../../domain/binaryContainer.js";
import { MACOS_PKG_FORMAT } from "../../domain/macosPkgFormat.js";
import { unaccountedBytes } from "../../domain/unaccountedBytes.js";
import { readArtifactFileBytes } from "../ArtifactFileRange.js";
import type { XarHeapRange, XarToc } from "./XarToc.js";

/** Bytes in one `package_trailer_t`: magic, version, type, length, reserved. */
const TRAILER_BYTES = 16;
const TRAILER_MAGIC = Buffer.from("t8lr", "latin1");
/** The trailer version `stapler` writes. */
const TRAILER_VERSION = 1;
const TRAILER_TERMINATOR = 1;
const TRAILER_TICKET = 2;

/**
 * The type and payload length of a version 1 `t8lr` trailer; undefined for any
 * other magic or version.
 */
const trailerFacts = (
  bytes: Buffer,
): { readonly type: number; readonly length: number } | undefined => {
  if (!bytes.subarray(0, 4).equals(TRAILER_MAGIC)) return undefined;
  const reader = new BinaryReader(bytes, true, MACOS_PKG_FORMAT);
  if (reader.u16(4) !== TRAILER_VERSION) return undefined;
  return { type: reader.u16(6), length: reader.u32(8) };
};

/** A notarization ticket that `stapler` appended after the XAR heap. */
export interface StapledTicket {
  /** File offset of the terminator trailer that opens the appended region. */
  readonly trailerStart: number;
  /** File offset of the ticket bytes. */
  readonly offset: number;
  readonly length: number;
}

/**
 * Find the trailer chain that `stapler` appends to a flat package: a zero-length
 * terminator trailer, the ticket, then a ticket trailer naming its length.
 * Apple reads the chain backwards from the end of the file
 * (`registerStapledTicketInPackage` in Security's notarization.cpp). Fields
 * are little-endian. Only that exact layout with version 1 trailers, starting
 * at or after `floor`, is recognized; anything else leaves the bytes
 * unexplained.
 */
const readStapledTicket = async (
  handle: Pick<FileHandle, "read">,
  fileSize: number,
  floor: number,
  signal?: AbortSignal,
): Promise<StapledTicket | undefined> => {
  if (fileSize - floor < 2 * TRAILER_BYTES) return undefined;
  const readTrailer = async (position: number) =>
    trailerFacts(
      await readArtifactFileBytes(
        MACOS_PKG_FORMAT,
        handle,
        position,
        TRAILER_BYTES,
        fileSize,
        signal,
      ),
    );
  const ticket = await readTrailer(fileSize - TRAILER_BYTES);
  if (ticket?.type !== TRAILER_TICKET) return undefined;
  const offset = fileSize - TRAILER_BYTES - ticket.length;
  const trailerStart = offset - TRAILER_BYTES;
  if (trailerStart < floor) return undefined;
  const terminator = await readTrailer(trailerStart);
  if (terminator?.type !== TRAILER_TERMINATOR || terminator.length !== 0)
    return undefined;
  return { trailerStart, offset, length: ticket.length };
};

export interface XarHeapCoverage {
  /** The stapled ticket's file offset and length, as reported in metadata. */
  readonly stapledTicket: {
    readonly offset: number;
    readonly length: number;
  } | null;
  /** Why heap bytes remain unexplained; empty when every byte is declared. */
  readonly limitations: readonly string[];
}

/**
 * Account for every heap byte through a TOC range: file data, extended
 * attributes, the TOC checksum and signature blobs. Ranges past the heap are
 * refused elsewhere and account for nothing here. A stapled ticket after the
 * last declared range accounts for the rest of the file.
 */
export const xarHeapCoverage = async ({
  handle,
  fileSize,
  heapOffset,
  toc,
  signal,
}: {
  readonly handle: Pick<FileHandle, "read">;
  readonly fileSize: number;
  readonly heapOffset: number;
  readonly toc: Pick<XarToc, "files" | "metadataRanges">;
  readonly signal: AbortSignal | undefined;
}): Promise<XarHeapCoverage> => {
  const heapLength = fileSize - heapOffset;
  const declared: XarHeapRange[] = [...toc.metadataRanges];
  for (const file of toc.files)
    if (file.data !== null)
      declared.push({ offset: file.data.offset, size: file.data.length });
  const extents = declared.filter(
    (range) =>
      range.offset <= heapLength && range.size <= heapLength - range.offset,
  );
  let declaredEnd = 0;
  for (const range of extents)
    declaredEnd = Math.max(declaredEnd, range.offset + range.size);
  const ticket = await readStapledTicket(
    handle,
    fileSize,
    heapOffset + declaredEnd,
    signal,
  );
  const heapEnd =
    ticket === undefined ? heapLength : ticket.trailerStart - heapOffset;
  const gap = unaccountedBytes(0, heapEnd, extents);
  return {
    stapledTicket:
      ticket === undefined
        ? null
        : { offset: ticket.offset, length: ticket.length },
    limitations:
      gap.firstOffset === null
        ? []
        : [
            `${String(gap.bytes)} byte(s) in ${String(gap.ranges)} range(s) of the XAR heap, the first at file offset ${String(heapOffset + gap.firstOffset)}, lie outside the TOC checksum, signatures, extended attributes and every stored file and were not exposed as entries.`,
          ],
  };
};
