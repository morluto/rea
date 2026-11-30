import { constants as zlibConstants, gunzipSync } from "node:zlib";

/**
 * RFC 1952 gzip member framing shared by the readers that accept a
 * gzip-compressed archive stream (tar, cpio). Only the member header is
 * interpreted here; decompression of whole streams belongs to the readers.
 */

/** RFC 1952 member header: ID1, ID2 and CM 8 (deflate). */
export const hasGzipMagic = (prefix: Uint8Array): boolean =>
  prefix.length >= 3 &&
  prefix[0] === 0x1f &&
  prefix[1] === 0x8b &&
  prefix[2] === 0x08;

/**
 * Compressed bytes a format probe inflates after the member header. Deflate
 * expands at most about 1032:1, so the probe output stays under the cap below.
 */
const GZIP_PROBE_INPUT_BYTES = 2048;
const GZIP_PROBE_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * Prefix needed for a gzip member with an RFC 1952 FEXTRA field. XLEN is a
 * 16-bit byte count, so readers can extend acquisition only for this framing
 * without raising their ordinary format probe limit.
 */
export const gzipExtraFieldProbeBytes = (prefix: Uint8Array): number =>
  prefix.length >= 12 && hasGzipMagic(prefix) && (prefix[3]! & 0x4) !== 0
    ? 12 + (prefix[10]! | (prefix[11]! << 8)) + GZIP_PROBE_INPUT_BYTES + 8
    : 0;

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

/**
 * The first decompressed bytes of a gzip member, for recognizing what it
 * holds, or `undefined` when the prefix is not a readable gzip member. Only a
 * bounded prefix is inflated.
 */
export const inflateGzipProbe = (prefix: Uint8Array): Buffer | undefined => {
  if (!hasGzipMagic(prefix)) return undefined;
  try {
    // Leave out the last 8 bytes: when the prefix is the whole file they are
    // the CRC32 and ISIZE trailer, which a probe must not verify. A damaged
    // trailer is the reader's fact to report, not a reason to forget the
    // archive. The bound applies to compressed data after the header's
    // optional fields, so a long name or comment does not hide the content.
    const header = gzipHeaderBytes(prefix);
    if (header === undefined) return undefined;
    const input = prefix.subarray(
      0,
      Math.min(header + GZIP_PROBE_INPUT_BYTES, prefix.length - 8),
    );
    return gunzipSync(input, {
      finishFlush: zlibConstants.Z_SYNC_FLUSH,
      maxOutputLength: GZIP_PROBE_OUTPUT_BYTES,
    });
  } catch {
    // A corrupt or oversized prefix is not a claim; the bytes stay unrecognized.
    return undefined;
  }
};
