import { BinaryReader } from "./binaryContainer.js";

const strayJpegPrefix = Buffer.from("ffd9ffd8ffd8", "hex");
export const jpegMarkerPairBytes = 4;

export const jpegPrefixBytes = (bytes: Buffer, sharedVersion?: number) =>
  (sharedVersion === undefined || sharedVersion < 8) &&
  bytes.subarray(0, strayJpegPrefix.length).equals(strayJpegPrefix)
    ? jpegMarkerPairBytes
    : 0;

const segment = (reader: BinaryReader, offset: number) => {
  const { bytes } = reader;
  let at = offset;
  if (bytes[at++] !== 0xff) return;
  while (bytes[at] === 0xff) at++;
  if (at + 3 > bytes.length - 2) return;
  const marker = bytes[at++]!;
  if (marker === 0xd9 && reader.u16(at) === 0xffd8)
    return { marker, at, size: 2 };
  if (!marker || (marker >= 0xd0 && marker <= 0xd9)) return;
  const size = reader.u16(at);
  if (size < 2 || at + size > bytes.length - 2) return;
  return { marker, at, size };
};

const completeTables = (bytes: Buffer, marker: number) => {
  let at = 0;
  while (at < bytes.length) {
    const info = bytes[at++]!;
    if ((info & 15) > 3 || info > 0x13) return false;
    if (marker === 0xdb) {
      const width = info < 0x10 ? 1 : 2;
      const end = at + 64 * width;
      if (end > bytes.length) return false;
      for (; at < end; at += width) {
        if (bytes[at] === 0 && (width === 1 || bytes[at + 1] === 0))
          return false;
      }
    } else {
      if (at + 16 > bytes.length) return false;
      let symbols = 0;
      let available = 1;
      for (let i = 0; i < 16; i++) {
        const count = bytes[at++]!;
        available = 2 * available - count;
        if (available <= 0) return false;
        symbols += count;
      }
      if (!symbols || symbols > 256) return false;
      at += symbols;
    }
  }
  return at !== 0 && at === bytes.length;
};

export const readJpegTables = (input: Buffer, version: number) => {
  const bytes = input.subarray(jpegPrefixBytes(input, version));
  const reader = new BinaryReader(bytes, false, "swf");
  const end = bytes.length - 2;
  if (end < 2 || reader.u16(0) !== 0xffd8 || reader.u16(end) !== 0xffd9)
    return null;
  let cursor = 2;
  let found = false;
  while (cursor < end) {
    const part = segment(reader, cursor);
    if (!part) return null;
    const { marker, at, size } = part;
    if (marker === 0xdb || marker === 0xc4) {
      if (!completeTables(bytes.subarray(at + 2, at + size), marker))
        return null;
      found = true;
    } else if (marker === 0xdd) {
      if (size !== 4) return null;
    } else if (marker !== 0xfe && (marker < 0xe0 || marker > 0xef)) return null;
    cursor = at + size;
  }
  return found ? bytes.subarray(0, end) : null;
};

export const jpegDimensions = (bytes: Buffer) => {
  const reader = new BinaryReader(bytes, false, "swf");
  if (bytes.length < 4 || reader.u16(bytes.length - 2) !== 0xffd9) return;
  let at = 2;
  let frame: { width: number; height: number } | undefined;
  let strayMarkersAt: number | undefined;
  let quantization = false;
  let huffman = false;
  let incompleteTables = false;
  while (at < bytes.length - 2) {
    const part = segment(reader, at);
    if (!part) return;
    const { marker, size } = part;
    at = part.at;
    if (marker === 0xd9) {
      if (frame || strayMarkersAt !== undefined) return;
      strayMarkersAt = at - 2;
    }
    if (marker === 0xdb) quantization = true;
    if (marker === 0xc4) huffman = true;
    if (
      (marker === 0xdb || marker === 0xc4) &&
      !completeTables(bytes.subarray(at + 2, at + size), marker)
    )
      incompleteTables = true;
    if (marker === 0xda) {
      if (
        size < 8 ||
        size !== 6 + 2 * bytes[at + 2]! ||
        at + size === bytes.length - 2
      )
        return;
      return (
        frame && {
          ...frame,
          hasTables: quantization && huffman && !incompleteTables,
          ...(strayMarkersAt === undefined ? {} : { strayMarkersAt }),
        }
      );
    }
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      if (frame || size < 11 || size !== 8 + 3 * bytes[at + 7]!) return;
      const height = reader.u16(at + 3);
      const width = reader.u16(at + 5);
      if (!width || !height) return;
      frame = { width, height };
    }
    at += size;
  }
  return;
};
