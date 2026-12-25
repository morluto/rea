import { crc32, inflateRawSync } from "node:zlib";

import { nodeCodecResult } from "../../kernel/nodeCodecResult.js";
import { systemCodeFromError } from "../../kernel/reportedSystemCode.js";
import { BinaryReader } from "../binaryContainer.js";
import { err, ok, type Result } from "../result.js";

const GZIP_ID1 = 0x1f;
const GZIP_ID2 = 0x8b;
const CM_DEFLATE = 0x08;
const FTEXT_RESERVED = 0xe0;
const FHCRC = 0x02;
const FEXTRA = 0x04;
const FNAME = 0x08;
const FCOMMENT = 0x10;

export const GZIP_TRAILER_BYTES = 8;

export const gzipHeaderEnd = (
  reader: BinaryReader,
  start: number,
): number | "invalid" | null => {
  const { bytes } = reader;
  if (start + 10 > bytes.length) return null;
  if (bytes[start + 2] !== CM_DEFLATE) return "invalid";
  const flags = bytes[start + 3] ?? 0;
  if ((flags & FTEXT_RESERVED) !== 0) return "invalid";
  let cursor = start + 10;
  if ((flags & FEXTRA) !== 0) {
    if (cursor + 2 > bytes.length) return null;
    cursor += 2 + reader.u16(cursor);
  }
  for (const flag of [FNAME, FCOMMENT]) {
    if ((flags & flag) === 0) continue;
    const zero = bytes.indexOf(0, cursor);
    if (zero < 0) return null;
    cursor = zero + 1;
  }
  if ((flags & FHCRC) === 0) return cursor > bytes.length ? null : cursor;
  if (cursor + 2 > bytes.length) return null;
  if (reader.u16(cursor) !== (crc32(bytes.subarray(start, cursor)) & 0xffff))
    return "invalid";
  return cursor + 2;
};

export const gzipTrailerMatches = (
  reader: BinaryReader,
  offset: number,
  output: Buffer,
): boolean =>
  reader.u32(offset) === crc32(output) &&
  reader.u32(offset + 4) === output.length >>> 0;

export const inflateFirstGzipMember = (
  bytes: Uint8Array,
  maxOutputLength: number,
): Result<
  { readonly output: Buffer; readonly end: number },
  "too_large" | "unreadable"
> => {
  const reader = new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    true,
    "gzip",
  );
  if (bytes[0] !== GZIP_ID1 || bytes[1] !== GZIP_ID2) return err("unreadable");
  const body = gzipHeaderEnd(reader, 0);
  if (typeof body !== "number") return err("unreadable");
  let inflated: ReturnType<typeof nodeCodecResult>;
  try {
    inflated = nodeCodecResult(
      inflateRawSync(reader.bytes.subarray(body), {
        info: true,
        maxOutputLength,
      }),
    );
  } catch (cause: unknown) {
    return err(
      systemCodeFromError(cause) === "ERR_BUFFER_TOO_LARGE"
        ? "too_large"
        : "unreadable",
    );
  }
  const trailer = body + inflated.consumedBytes;
  const end = trailer + GZIP_TRAILER_BYTES;
  return end <= bytes.length &&
    gzipTrailerMatches(reader, trailer, inflated.buffer)
    ? ok({ output: inflated.buffer, end })
    : err("unreadable");
};
