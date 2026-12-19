import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";

import { BinaryReader } from "../../domain/binaryContainer.js";
import { MACOS_PKG_FORMAT } from "../../domain/macosPkgFormat.js";
import { unaccountedBytes } from "../../domain/unaccountedBytes.js";
import { readArtifactFileBytes } from "../ArtifactFileRange.js";
import type { XarHeapRange, XarToc } from "./XarToc.js";

const TRAILER_BYTES = 16;
const TRAILER_MAGIC = Buffer.from("t8lr", "latin1");
const TRAILER_VERSION = 1;
const TRAILER_TERMINATOR = 1;
const TRAILER_TICKET = 2;
const TICKET_MAGIC = Buffer.from("s8ch", "latin1");
const TICKET_HASH_CHUNK_BYTES = 64 * 1024;

const trailerFacts = (
  bytes: Buffer,
): { readonly type: number; readonly length: number } | undefined => {
  if (!bytes.subarray(0, 4).equals(TRAILER_MAGIC)) return undefined;
  const reader = new BinaryReader(bytes, true, MACOS_PKG_FORMAT);
  if (reader.u16(4) !== TRAILER_VERSION) return undefined;
  return { type: reader.u16(6), length: reader.u32(8) };
};

export interface StapledTicket {
  readonly trailerStart: number;
  readonly offset: number;
  readonly length: number;
}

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

export type StapledTicketMagic = "s8ch" | "unknown";

export interface XarHeapCoverage {
  readonly stapledTicket: {
    readonly offset: number;
    readonly length: number;
    readonly sha256: string;
    readonly magic: StapledTicketMagic;
  } | null;
  readonly limitations: readonly string[];
}

const inspectStapledTicket = async (
  handle: Pick<FileHandle, "read">,
  fileSize: number,
  offset: number,
  length: number,
  signal?: AbortSignal,
): Promise<{
  readonly sha256: string;
  readonly magic: StapledTicketMagic;
}> => {
  const hash = createHash("sha256");
  let magic: StapledTicketMagic = "unknown";
  if (length > 0) {
    const scratch = Buffer.allocUnsafe(
      Math.min(length, TICKET_HASH_CHUNK_BYTES),
    );
    let consumed = 0;
    while (consumed < length) {
      const size = Math.min(TICKET_HASH_CHUNK_BYTES, length - consumed);
      const destination =
        size === scratch.length ? scratch : scratch.subarray(0, size);
      await readArtifactFileBytes(
        MACOS_PKG_FORMAT,
        handle,
        offset + consumed,
        size,
        fileSize,
        signal,
        destination,
      );
      if (consumed === 0 && size >= TICKET_MAGIC.length)
        magic = destination
          .subarray(0, TICKET_MAGIC.length)
          .equals(TICKET_MAGIC)
          ? "s8ch"
          : "unknown";
      hash.update(destination);
      consumed += size;
    }
  }
  return { sha256: hash.digest("hex"), magic };
};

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
  const ticketFacts =
    ticket === undefined
      ? null
      : {
          offset: ticket.offset,
          length: ticket.length,
          ...(await inspectStapledTicket(
            handle,
            fileSize,
            ticket.offset,
            ticket.length,
            signal,
          )),
        };
  const heapEnd =
    ticket === undefined ? heapLength : ticket.trailerStart - heapOffset;
  const gap = unaccountedBytes(0, heapEnd, extents);
  return {
    stapledTicket: ticketFacts,
    limitations:
      gap.firstOffset === null
        ? []
        : [
            `${String(gap.bytes)} byte(s) in ${String(gap.ranges)} range(s) of the XAR heap, the first at file offset ${String(heapOffset + gap.firstOffset)}, lie outside the TOC checksum, signatures, extended attributes and every stored file and were not exposed as entries.`,
          ],
  };
};
