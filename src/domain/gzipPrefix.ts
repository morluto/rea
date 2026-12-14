import { constants as zlibConstants, inflateRawSync } from "node:zlib";

/** RFC 1952 member header: ID1, ID2 and CM 8 (deflate). */
export const hasGzipMagic = (prefix: Uint8Array): boolean =>
  prefix.length >= 3 &&
  prefix[0] === 0x1f &&
  prefix[1] === 0x8b &&
  prefix[2] === 0x08;

/**
 * Compressed bytes the gzip probe inflates after the first header. Deflate expands at
 * most about 1032:1, so the probe output stays under the cap below.
 */
const GZIP_PROBE_INPUT_BYTES = 2048;
const GZIP_PROBE_OUTPUT_BYTES = 4 * 1024 * 1024;

// Keep the same ceiling as a member with a maximal RFC 1952 XLEN.
const MAX_GZIP_PROBE_BYTES = 12 + 0xffff + GZIP_PROBE_INPUT_BYTES;

/**
 * Bytes of an RFC 1952 member header, including FEXTRA, FNAME, FCOMMENT and
 * FHCRC, or `undefined` when the prefix ends inside it.
 */
const gzipHeaderBytes = (prefix: Uint8Array): number | undefined => {
  if (prefix.length < 10) return undefined;
  const flags = prefix[3]!;
  let at = 10;
  if ((flags & 0x4) !== 0) {
    if (prefix.length < at + 2) return undefined;
    at += 2 + (prefix[at]! | (prefix[at + 1]! << 8));
  }
  for (const flag of [0x8, 0x10]) {
    if ((flags & flag) === 0) continue;
    const end = prefix.indexOf(0, at);
    if (end === -1) return undefined;
    at = end + 1;
  }
  if ((flags & 0x2) !== 0) at += 2;
  return at <= prefix.length ? at : undefined;
};

/** Grow the probe only when optional RFC 1952 framing needs more bytes. */
export const gzipProbePrefixBytes = (prefix: Uint8Array): number => {
  if (prefix.length < 12 || !hasGzipMagic(prefix)) return 0;
  const flags = prefix[3]!;
  if ((flags & 0x18) !== 0) {
    const header = gzipHeaderBytes(prefix);
    return header === undefined
      ? MAX_GZIP_PROBE_BYTES
      : Math.min(header + GZIP_PROBE_INPUT_BYTES, MAX_GZIP_PROBE_BYTES);
  }
  if ((flags & 0x4) === 0) return 0;
  return 12 + (prefix[10]! | (prefix[11]! << 8)) + GZIP_PROBE_INPUT_BYTES;
};

/** RFC 1952 member trailer: CRC32 and ISIZE. */
const GZIP_MEMBER_TRAILER_BYTES = 8;

/**
 * Join enough leading bytes across gzip members to identify the format.
 * The selected reader owns trailer validation and any trailing bytes.
 */
export const readGzipPrefix = (
  prefix: Uint8Array,
  needed: number,
): Buffer | null => {
  if (!hasGzipMagic(prefix)) return null;
  try {
    // The bound applies to compressed data after the first header's optional
    // fields, so a long name or comment does not hide the first block.
    const first = gzipHeaderBytes(prefix);
    if (first === undefined) return null;
    const window = prefix.subarray(0, first + GZIP_PROBE_INPUT_BYTES);
    // Each member's deflate data is inflated raw and its trailer is skipped
    // unchecked: a damaged trailer or appended data is the reader's fact to
    // report after format recognition. Members are joined, so an empty
    // first member or a header split across members is still found.
    const inflated: Buffer[] = [];
    let produced = 0;
    let offset = 0;
    while (produced < needed) {
      const header = gzipHeaderBytes(window.subarray(offset));
      if (header === undefined) break;
      const data = window.subarray(offset + header);
      const { buffer, engine } = inflateRawSync(data, {
        finishFlush: zlibConstants.Z_SYNC_FLUSH,
        info: true,
        maxOutputLength: GZIP_PROBE_OUTPUT_BYTES - produced,
      }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
      inflated.push(buffer);
      produced += buffer.length;
      // Input that ran out inside the member leaves nothing after it to read.
      if (engine.bytesWritten >= data.length) break;
      offset += header + engine.bytesWritten + GZIP_MEMBER_TRAILER_BYTES;
      if (!hasGzipMagic(window.subarray(offset))) break;
    }
    return Buffer.concat(inflated, produced);
  } catch {
    // A corrupt or oversized prefix is not a claim; the bytes stay unrecognized.
    return null;
  }
};
