/**
 * Android binary XML (AXML) chunk layout shared by the AXML parser modules:
 * chunk types, the chunk header and typed failures. Layout source: AOSP
 * `frameworks/base/libs/androidfw/include/androidfw/ResourceTypes.h`. Every
 * number is little-endian.
 */
import { BinaryFormatFailure, type BinaryReader } from "./binaryContainer.js";

export const AXML_FORMAT = "android-binary-xml";

/** `ResChunk_header`: u16 type, u16 header size, u32 chunk size. */
export const CHUNK_HEADER_BYTES = 8;

/** A string-pool reference that names no string. */
export const NO_ENTRY = 0xffffffff;

/** Chunk types this parser interprets. */
export const AxmlChunkType = {
  stringPool: 0x0001,
  xml: 0x0003,
  startNamespace: 0x0100,
  endNamespace: 0x0101,
  startElement: 0x0102,
  endElement: 0x0103,
  characterData: 0x0104,
  resourceMap: 0x0180,
} as const;

/** `ResXMLTree_node`: chunk header, line number and comment reference. */
export const XML_NODE_HEADER_BYTES = 0x10;

export interface ChunkHeader {
  readonly offset: number;
  readonly type: number;
  readonly headerBytes: number;
  readonly totalBytes: number;
}

export const hex = (value: number, digits: number): string =>
  value.toString(16).padStart(digits, "0");

const at = (offset: number | undefined) =>
  offset === undefined ? {} : { offset };

export const malformed = (
  detail: string,
  offset: number | undefined,
  field: string,
): BinaryFormatFailure =>
  new BinaryFormatFailure("malformed", detail, {
    format: AXML_FORMAT,
    field,
    ...at(offset),
  });

export const truncated = (
  detail: string,
  offset: number | undefined,
  field: string,
): BinaryFormatFailure =>
  new BinaryFormatFailure("truncated", detail, {
    format: AXML_FORMAT,
    field,
    ...at(offset),
  });

/** Read one chunk header and check that the chunk fits inside its parent. */
export const readChunkHeader = (
  reader: BinaryReader,
  offset: number,
  parentEnd: number,
  label: string,
): ChunkHeader => {
  const where = `${label} at 0x${hex(offset, 1)}`;
  if (parentEnd - offset < CHUNK_HEADER_BYTES)
    throw truncated(
      `${where} has no room for its 8-byte chunk header`,
      offset,
      label,
    );
  const type = reader.u16(offset);
  const headerBytes = reader.u16(offset + 2);
  const totalBytes = reader.u32(offset + 4);
  if (headerBytes < CHUNK_HEADER_BYTES || headerBytes > totalBytes)
    throw malformed(
      `${where} declares header size ${String(headerBytes)} and chunk size ${String(totalBytes)}`,
      offset,
      label,
    );
  if (totalBytes > parentEnd - offset)
    throw truncated(
      `${where} declares ${String(totalBytes)} bytes, past the end of its parent`,
      offset,
      label,
    );
  return { offset, type, headerBytes, totalBytes };
};

/** Require at least `bytes` of fixed header in this chunk. */
export const requireHeader = (
  chunk: ChunkHeader,
  bytes: number,
  label: string,
): void => {
  if (chunk.headerBytes < bytes)
    throw malformed(
      `${label} at 0x${hex(chunk.offset, 1)} has a ${String(chunk.headerBytes)}-byte header; ${String(bytes)} bytes are required`,
      chunk.offset,
      label,
    );
};

/**
 * Require at least `bytes` of body after the header, inside this chunk, so a
 * record never reads fields from the bytes that follow it.
 */
export const requireBody = (
  chunk: ChunkHeader,
  bytes: number,
  label: string,
): void => {
  const available = chunk.totalBytes - chunk.headerBytes;
  if (available < bytes)
    throw truncated(
      `${label} at 0x${hex(chunk.offset, 1)} has a ${String(available)}-byte body; ${String(bytes)} bytes are required`,
      chunk.offset,
      label,
    );
};
