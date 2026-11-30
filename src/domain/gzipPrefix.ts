import { constants as zlibConstants, gunzipSync } from "node:zlib";

/** RFC 1952 member header: ID1, ID2 and CM 8 (deflate). */
export const hasGzipMagic = (prefix: Uint8Array): boolean =>
  prefix.length >= 3 &&
  prefix[0] === 0x1f &&
  prefix[1] === 0x8b &&
  prefix[2] === 0x08;

/** Deflate expands at most about 1032:1; keep format probing bounded. */
const GZIP_PROBE_INPUT_BYTES = 2048;
const GZIP_PROBE_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Extend acquisition only for the RFC 1952 16-bit FEXTRA framing. */
export const gzipExtraFieldProbeBytes = (prefix: Uint8Array): number =>
  prefix.length >= 12 && hasGzipMagic(prefix) && (prefix[3]! & 0x4) !== 0
    ? 12 + (prefix[10]! | (prefix[11]! << 8)) + GZIP_PROBE_INPUT_BYTES + 8
    : 0;

/** Bytes of a complete RFC 1952 header, including its optional fields. */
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

/** Decode only enough of a gzip member to identify its contained format. */
export const readGzipPrefix = (prefix: Uint8Array): Buffer | undefined => {
  if (!hasGzipMagic(prefix)) return undefined;
  try {
    const header = gzipHeaderBytes(prefix);
    if (header === undefined) return undefined;
    // Leave out the last eight bytes: when this is the whole file they are
    // CRC32 and ISIZE. Full validation belongs to the selected reader.
    const input = prefix.subarray(
      0,
      Math.min(header + GZIP_PROBE_INPUT_BYTES, prefix.length - 8),
    );
    return gunzipSync(input, {
      finishFlush: zlibConstants.Z_SYNC_FLUSH,
      maxOutputLength: GZIP_PROBE_OUTPUT_BYTES,
    });
  } catch {
    return undefined;
  }
};
