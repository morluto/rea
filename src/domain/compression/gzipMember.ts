import { crc32, gunzipSync, inflateRawSync } from "node:zlib";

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

export const gzipHeaderLayout = (
  reader: BinaryReader,
  start: number,
):
  | { readonly end: number; readonly checksumOffset: number | null }
  | "invalid"
  | null => {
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
  const checksumOffset = (flags & FHCRC) === 0 ? null : cursor;
  const end = checksumOffset === null ? cursor : cursor + 2;
  return end > bytes.length ? null : { end, checksumOffset };
};

export const gzipHeaderEnd = (
  reader: BinaryReader,
  start: number,
): number | "invalid" | null => {
  const layout = gzipHeaderLayout(reader, start);
  if (layout === "invalid" || layout === null) return layout;
  const { end, checksumOffset } = layout;
  if (
    checksumOffset !== null &&
    reader.u16(checksumOffset) !==
      (crc32(reader.bytes.subarray(start, checksumOffset)) & 0xffff)
  )
    return "invalid";
  return end;
};

export const gzipTrailerMatches = (
  reader: BinaryReader,
  offset: number,
  output: Buffer,
): boolean =>
  reader.u32(offset) === crc32(output) &&
  reader.u32(offset + 4) === output.length >>> 0;

interface InflatedGzip {
  readonly output: Buffer;
  readonly end: number;
}

export type GzipFailure = "too_large" | "truncated" | "unreadable";

export const gzipReader = (bytes: Uint8Array): BinaryReader =>
  new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    true,
    "gzip",
  );

const startsGzipMember = ({ bytes }: BinaryReader, start: number): boolean =>
  bytes[start] === GZIP_ID1 && bytes[start + 1] === GZIP_ID2;

const inflateGzipMemberAt = (
  reader: BinaryReader,
  start: number,
  maxOutputLength: number,
): Result<InflatedGzip, GzipFailure> => {
  const { bytes } = reader;
  if (!startsGzipMember(reader, start))
    return err(
      bytes.length === start ||
        (bytes.length === start + 1 && bytes[start] === GZIP_ID1)
        ? "truncated"
        : "unreadable",
    );
  const body = gzipHeaderEnd(reader, start);
  if (body === null) return err("truncated");
  if (body === "invalid") return err("unreadable");
  let inflated: ReturnType<typeof nodeCodecResult>;
  try {
    inflated = nodeCodecResult(
      inflateRawSync(bytes.subarray(body), {
        info: true,
        maxOutputLength: Math.max(1, maxOutputLength),
      }),
    );
  } catch (cause: unknown) {
    const code = systemCodeFromError(cause);
    if (code === "ERR_BUFFER_TOO_LARGE") return err("too_large");
    return err(code === "Z_BUF_ERROR" ? "truncated" : "unreadable");
  }
  if (inflated.buffer.length > maxOutputLength) return err("too_large");
  const trailer = body + inflated.consumedBytes;
  const end = trailer + GZIP_TRAILER_BYTES;
  if (end > bytes.length) return err("truncated");
  return gzipTrailerMatches(reader, trailer, inflated.buffer)
    ? ok({ output: inflated.buffer, end })
    : err("unreadable");
};

export const inflateFirstGzipMember = (
  bytes: Uint8Array,
  maxOutputLength: number,
): Result<InflatedGzip, GzipFailure> =>
  inflateGzipMemberAt(gzipReader(bytes), 0, maxOutputLength);

const walkGzipMembers = (
  bytes: Uint8Array,
  maxOutputLength: number,
): Result<InflatedGzip, GzipFailure> => {
  const reader = gzipReader(bytes);
  let output: Buffer = Buffer.alloc(0);
  let length = 0;
  let end = 0;
  do {
    const member = inflateGzipMemberAt(reader, end, maxOutputLength - length);
    if (!member.ok) return member;
    const inflated = member.value.output;
    const total = length + inflated.length;
    if (length === 0) output = inflated;
    else {
      if (total > output.length) {
        const grown = Buffer.alloc(Math.min(maxOutputLength, total * 2));
        output.copy(grown, 0, 0, length);
        output = grown;
      }
      inflated.copy(output, length);
    }
    length = total;
    end = member.value.end;
  } while (startsGzipMember(reader, end));
  return ok({ output: output.subarray(0, length), end });
};

export const inflateGzipMembers = (
  bytes: Uint8Array,
  maxOutputLength: number,
): Result<InflatedGzip, GzipFailure> => {
  try {
    const { buffer, consumedBytes } = nodeCodecResult(
      gunzipSync(bytes, {
        info: true,
        maxOutputLength: Math.max(1, maxOutputLength),
      }),
    );
    return buffer.length > maxOutputLength
      ? err("too_large")
      : ok({ output: buffer, end: consumedBytes });
  } catch (cause: unknown) {
    return systemCodeFromError(cause) === "ERR_BUFFER_TOO_LARGE"
      ? err("too_large")
      : walkGzipMembers(bytes, maxOutputLength);
  }
};
