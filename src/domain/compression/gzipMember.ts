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

interface InflatedGzip {
  readonly output: Buffer;
  readonly end: number;
}

type GzipFailure = "too_large" | "truncated" | "unreadable";

const gzipReader = (bytes: Uint8Array): BinaryReader =>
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
        maxOutputLength,
      }),
    );
  } catch (cause: unknown) {
    const code = systemCodeFromError(cause);
    if (code === "ERR_BUFFER_TOO_LARGE") return err("too_large");
    return err(code === "Z_BUF_ERROR" ? "truncated" : "unreadable");
  }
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

export const inflateGzipMembers = (
  bytes: Uint8Array,
  maxOutputLength: number,
): Result<InflatedGzip, GzipFailure> => {
  const reader = gzipReader(bytes);
  const outputs: Buffer[] = [];
  let length = 0;
  let end = 0;
  do {
    const member = inflateGzipMemberAt(
      reader,
      end,
      Math.max(1, maxOutputLength - length),
    );
    if (!member.ok) return member;
    outputs.push(member.value.output);
    length += member.value.output.length;
    if (length > maxOutputLength) return err("too_large");
    end = member.value.end;
  } while (startsGzipMember(reader, end));
  const [first] = outputs;
  return ok({
    output:
      first !== undefined && outputs.length === 1
        ? first
        : Buffer.concat(outputs, length),
    end,
  });
};
