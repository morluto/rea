import { constants as zlibConstants, crc32, gunzipSync } from "node:zlib";

import { isStrictUtf8 } from "./strictUtf8.js";

/**
 * POSIX tar headers (POSIX.1-2001 `pax` and `ustar`, IEEE Std 1003.1-2017
 * "pax" Extended Description) and the GNU tar extensions documented in the
 * GNU tar manual, "Basic Tar Format". Every header is one 512-byte block;
 * member data follows in whole blocks. Only headers are interpreted here.
 */
export const TAR_BLOCK_BYTES = 512;

/** The ustar `magic` field at offset 257: POSIX `ustar\0` or GNU `ustar ` + ` \0`. */
const TAR_MAGIC_OFFSET = 257;
const TAR_CHECKSUM_OFFSET = 148;
const TAR_CHECKSUM_BYTES = 8;

/** RFC 1952 member header: ID1, ID2 and CM 8 (deflate). */
export const hasGzipMagic = (prefix: Uint8Array): boolean =>
  prefix.length >= 3 &&
  prefix[0] === 0x1f &&
  prefix[1] === 0x8b &&
  prefix[2] === 0x08;

/** Header dialect, from the `magic` and `version` fields. */
export type TarHeaderDialect = "ustar" | "gnu" | "v7";

export const tarHeaderDialect = (
  block: Uint8Array,
): TarHeaderDialect | undefined => {
  if (block.length < TAR_MAGIC_OFFSET + 8) return undefined;
  const magic = Buffer.from(
    block.buffer,
    block.byteOffset + TAR_MAGIC_OFFSET,
    8,
  ).toString("latin1");
  if (magic === "ustar\u000000") return "ustar";
  // Some ustar writers leave the version field as spaces or NULs.
  if (magic.startsWith("ustar\u0000")) return "ustar";
  if (magic === "ustar  \u0000") return "gnu";
  // V7 has no magic. Require its header checksum before claiming an otherwise
  // unmarked block; the numeric fields are checked by parseTarHeaderBlock.
  return tarHeaderChecksumMatches(block) ? "v7" : undefined;
};

/** Whether every byte is zero, as in the end-of-archive blocks. */
export const isZeroBlock = (block: Uint8Array): boolean =>
  block.every((byte) => byte === 0);

/**
 * Whether the header checksum agrees: the sum of all header bytes with the
 * checksum field read as spaces. Historic writers summed signed bytes, which
 * POSIX readers also accept.
 */
export const tarHeaderChecksumMatches = (block: Uint8Array): boolean => {
  if (block.length < TAR_BLOCK_BYTES) return false;
  const declared = parseTarNumber(
    block.subarray(
      TAR_CHECKSUM_OFFSET,
      TAR_CHECKSUM_OFFSET + TAR_CHECKSUM_BYTES,
    ),
  );
  if (declared === undefined) return false;
  let unsigned = 0;
  let signed = 0;
  for (let index = 0; index < TAR_BLOCK_BYTES; index++) {
    const byte =
      index >= TAR_CHECKSUM_OFFSET &&
      index < TAR_CHECKSUM_OFFSET + TAR_CHECKSUM_BYTES
        ? 0x20
        : block[index]!;
    unsigned += byte;
    signed += byte >= 0x80 ? byte - 0x100 : byte;
  }
  return declared === BigInt(unsigned) || declared === BigInt(signed);
};

/**
 * A numeric header field: octal digits with optional leading spaces and a
 * NUL or space terminator, or the GNU base-256 form flagged by the high bit
 * of the first byte. `undefined` when the field is neither.
 */
export const parseTarNumber = (field: Uint8Array): bigint | undefined => {
  if (field.length === 0) return undefined;
  if ((field[0]! & 0x80) !== 0) {
    // GNU base-256: the remaining bits are a big-endian two's complement
    // number, so 0xff bytes encode a negative value such as a pre-1970 time.
    let value = BigInt(field[0]! & 0x7f);
    for (let index = 1; index < field.length; index++)
      value = (value << 8n) | BigInt(field[index]!);
    const bits = BigInt(field.length * 8 - 1);
    return (field[0]! & 0x40) === 0 ? value : value - (1n << bits);
  }
  let index = 0;
  while (index < field.length && field[index] === 0x20) index++;
  let value = 0n;
  for (; index < field.length; index++) {
    const byte = field[index]!;
    if (byte >= 0x30 && byte <= 0x37) value = value * 8n + BigInt(byte - 0x30);
    else if (byte === 0 || byte === 0x20) break;
    else return undefined;
  }
  for (; index < field.length; index++)
    if (field[index] !== 0 && field[index] !== 0x20) return undefined;
  return value;
};

/** Bytes of a NUL-terminated header string field. */
const fieldBytes = (block: Uint8Array, offset: number, length: number) => {
  const field = block.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end);
};

/** One decoded tar header block, before pax or GNU long-name records apply. */
export interface TarHeaderBlock {
  readonly dialect: TarHeaderDialect;
  readonly name: Uint8Array;
  readonly mode: number;
  readonly uid: bigint;
  readonly gid: bigint;
  readonly size: bigint;
  readonly mtime: bigint;
  /** The raw `typeflag` byte; NUL is the historic regular-file flag. */
  readonly typeflag: number;
  readonly linkname: Uint8Array;
  readonly uname: Uint8Array;
  readonly gname: Uint8Array;
}

export type TarHeaderParse =
  | { readonly state: "header"; readonly header: TarHeaderBlock }
  | { readonly state: "zero" }
  | { readonly state: "invalid"; readonly reason: string };

/** Decode one 512-byte header block. */
export const parseTarHeaderBlock = (block: Uint8Array): TarHeaderParse => {
  if (block.length !== TAR_BLOCK_BYTES)
    return { state: "invalid", reason: "header block is incomplete" };
  if (isZeroBlock(block)) return { state: "zero" };
  const dialect = tarHeaderDialect(block);
  if (dialect === undefined)
    return {
      state: "invalid",
      reason: "header has neither recognized tar magic nor a valid v7 checksum",
    };
  if (!tarHeaderChecksumMatches(block))
    return { state: "invalid", reason: "header checksum does not match" };
  const number = (offset: number, length: number) =>
    parseTarNumber(block.subarray(offset, offset + length));
  const mode = number(100, 8);
  const uid = number(108, 8);
  const gid = number(116, 8);
  const size = number(124, 12);
  const mtime = number(136, 12);
  // Only a modification time may be negative.
  if (
    mode === undefined ||
    uid === undefined ||
    gid === undefined ||
    size === undefined ||
    mtime === undefined ||
    mode < 0n ||
    uid < 0n ||
    gid < 0n ||
    size < 0n
  )
    return { state: "invalid", reason: "header has a malformed numeric field" };
  const name = fieldBytes(block, 0, 100);
  // The ustar prefix field joins the name with a slash. GNU headers reuse
  // those bytes for access and change times, so they never carry a prefix.
  const prefix = dialect === "ustar" ? fieldBytes(block, 345, 155) : undefined;
  return {
    state: "header",
    header: {
      dialect,
      name:
        prefix === undefined || prefix.length === 0
          ? name
          : Buffer.concat([prefix, Buffer.from("/"), name]),
      mode: Number(mode & 0o7777n),
      uid,
      gid,
      size,
      mtime,
      typeflag: block[156]!,
      linkname: fieldBytes(block, 157, 100),
      uname: dialect === "v7" ? Buffer.alloc(0) : fieldBytes(block, 265, 32),
      gname: dialect === "v7" ? Buffer.alloc(0) : fieldBytes(block, 297, 32),
    },
  };
};

/** Whether a block is a checksum-valid ustar, GNU or v7 header. */
export const hasTarHeader = (prefix: Uint8Array): boolean =>
  prefix.length >= TAR_BLOCK_BYTES &&
  parseTarHeaderBlock(prefix.subarray(0, TAR_BLOCK_BYTES)).state === "header";

/**
 * Compressed bytes the gzip-wrapped tar probe inflates. Deflate expands at
 * most about 1032:1, so the probe output stays under the cap below.
 */
const GZIP_TAR_PROBE_INPUT_BYTES = 2048;
const GZIP_TAR_PROBE_OUTPUT_BYTES = 4 * 1024 * 1024;

const GZIP_MEMBER_TRAILER_BYTES = 8;
const GZIP_TAR_PROBE_AFTER_HEADER_BYTES =
  GZIP_TAR_PROBE_INPUT_BYTES + GZIP_MEMBER_TRAILER_BYTES;
// Keep the same ceiling as a member with a maximal RFC 1952 XLEN.
const MAX_GZIP_TAR_PROBE_BYTES =
  12 + 0xffff + GZIP_TAR_PROBE_AFTER_HEADER_BYTES;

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
export const gzipTarProbePrefixBytes = (prefix: Uint8Array): number => {
  if (prefix.length < 12 || !hasGzipMagic(prefix)) return 0;
  const flags = prefix[3]!;
  if ((flags & 0x18) !== 0) {
    const header = gzipHeaderBytes(prefix);
    return header === undefined
      ? MAX_GZIP_TAR_PROBE_BYTES
      : Math.min(
          header + GZIP_TAR_PROBE_AFTER_HEADER_BYTES,
          MAX_GZIP_TAR_PROBE_BYTES,
        );
  }
  if ((flags & 0x4) === 0) return 0;
  return (
    12 + (prefix[10]! | (prefix[11]! << 8)) + GZIP_TAR_PROBE_AFTER_HEADER_BYTES
  );
};

/**
 * Whether the leading bytes are a gzip member whose first decompressed block
 * is a tar header. Only a bounded prefix is inflated; a gzip stream that is
 * not tar is not claimed.
 */
export const hasGzipTarPrefix = (prefix: Uint8Array): boolean => {
  if (!hasGzipMagic(prefix)) return false;
  try {
    // Leave out the last 8 bytes: when the prefix is the whole file they are
    // the CRC32 and ISIZE trailer, which a probe must not verify. A damaged
    // trailer is the reader's fact to report, not a reason to forget the tar.
    // The bound applies to compressed data after the header's optional
    // fields, so a long name or comment does not hide the first block.
    const header = gzipHeaderBytes(prefix);
    if (header === undefined) return false;
    const input = prefix.subarray(
      0,
      Math.min(
        header + GZIP_TAR_PROBE_INPUT_BYTES,
        prefix.length - GZIP_MEMBER_TRAILER_BYTES,
      ),
    );
    const inflated = gunzipSync(input, {
      finishFlush: zlibConstants.Z_SYNC_FLUSH,
      maxOutputLength: GZIP_TAR_PROBE_OUTPUT_BYTES,
    });
    return hasTarHeader(inflated);
  } catch {
    // A corrupt or oversized prefix is not a claim; the bytes stay unrecognized.
    return false;
  }
};

/** Plain, gzip- or xz-wrapped tar, from a file's leading bytes. */
export const recognizeTarPrefix = (
  prefix: Uint8Array,
): "none" | "gzip" | "xz" | undefined =>
  hasTarHeader(prefix)
    ? "none"
    : hasGzipTarPrefix(prefix)
      ? "gzip"
      : hasXzStreamHeader(prefix)
        ? "xz"
        : undefined;

/** The `.xz` stream header magic (XZ spec §2.1.1). */
const XZ_MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
const XZ_STREAM_HEADER_BYTES = 12;
/** XZ `Check` field types with a defined per-block size (spec §6.2). */
const XZ_CHECK_BYTES: Readonly<Record<number, number>> = {
  0x00: 0, // none
  0x01: 4, // CRC32
  0x04: 8, // CRC64
  0x0a: 32, // SHA-256
};

/** Whether `bytes` begins with the `.xz` magic. */
export const hasXzMagic = (bytes: Uint8Array): boolean =>
  bytes.length >= XZ_MAGIC.length &&
  XZ_MAGIC.every((byte, index) => bytes[index] === byte);

/**
 * Whether `bytes` begins with a valid XZ stream header: magic, zero reserved
 * stream-flag bits, a defined check type, and the header CRC32. This is the
 * framing the magic alone cannot establish; each block's check and the block
 * stream after it are left to the decoder, which verifies them.
 */
export const hasXzStreamHeader = (bytes: Uint8Array): boolean => {
  if (bytes.length < XZ_STREAM_HEADER_BYTES) return false;
  if (!hasXzMagic(bytes)) return false;
  const flags0 = bytes[6]!;
  const flags1 = bytes[7]!;
  if (
    flags0 !== 0x00 ||
    (flags1 & 0xf0) !== 0 ||
    XZ_CHECK_BYTES[flags1 & 0x0f] === undefined
  )
    return false;
  const declared =
    (bytes[8]! | (bytes[9]! << 8) | (bytes[10]! << 16) | (bytes[11]! << 24)) >>>
    0;
  return crc32(bytes.subarray(6, 8)) === declared;
};

/**
 * Why a first block that carries tar magic or a valid v7 checksum is not a
 * header REA reads, or `undefined` when it has no such evidence.
 */
export const tarHeaderRefusal = (prefix: Uint8Array): string | undefined => {
  if (prefix.length < TAR_BLOCK_BYTES) return undefined;
  const block = prefix.subarray(0, TAR_BLOCK_BYTES);
  if (tarHeaderDialect(block) === undefined) return undefined;
  const parsed = parseTarHeaderBlock(block);
  return parsed.state === "invalid" ? `tar first ${parsed.reason}` : undefined;
};

/** Typeflags POSIX and GNU tar define (GNU tar manual, "Basic Tar Format"). */
export const TAR_TYPEFLAGS = {
  regular: [0x30, 0x00, 0x37],
  hardLink: 0x31,
  symlink: 0x32,
  characterDevice: 0x33,
  blockDevice: 0x34,
  directory: 0x35,
  fifo: 0x36,
  paxLocal: 0x78,
  paxGlobal: 0x67,
  gnuLongName: 0x4c,
  gnuLongLink: 0x4b,
  gnuVolumeLabel: 0x56,
  gnuSparse: 0x53,
} as const;

export type TarPaxRecords = ReadonlyMap<string, string>;

export interface TarPaxRecordError {
  readonly offset: number;
  readonly reason: string;
}

/**
 * Walk pax extended-header records: `"<length> <key>=<value>\n"`, where
 * `length` counts the whole record in bytes. Passes each record's raw keyword
 * and value slices to `onRecord`, leaving UTF-8 policy and key retention to
 * the caller. Returns the byte offset and reason of the first unreadable
 * record, or `undefined` when every record parsed (or `stop` was called).
 */
export const walkPaxRecords = (
  bytes: Uint8Array,
  onRecord: (key: Uint8Array, value: Uint8Array, stop: () => void) => void,
): TarPaxRecordError | undefined => {
  let offset = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  while (offset < bytes.length) {
    // Trailing NUL padding ends the records.
    if (bytes[offset] === 0 && bytes.subarray(offset).every((b) => b === 0))
      break;
    const space = bytes.indexOf(0x20, offset);
    if (space === -1 || space - offset > 20)
      return { offset, reason: "pax record has no length field" };
    const lengthText = Buffer.from(bytes.subarray(offset, space)).toString(
      "latin1",
    );
    if (!/^[1-9][0-9]*$/u.test(lengthText))
      return { offset, reason: "pax record length is not a decimal number" };
    const length = Number(lengthText);
    const end = offset + length;
    if (!Number.isSafeInteger(end) || end > bytes.length || end <= space + 1)
      return {
        offset,
        reason: "pax record length exceeds its extended header",
      };
    if (bytes[end - 1] !== 0x0a)
      return { offset, reason: "pax record does not end with a newline" };
    const body = bytes.subarray(space + 1, end - 1);
    const equals = body.indexOf(0x3d);
    if (equals <= 0) return { offset, reason: "pax record has no keyword" };
    onRecord(body.subarray(0, equals), body.subarray(equals + 1), stop);
    if (stopped) return undefined;
    offset = end;
  }
  return undefined;
};

/**
 * Keywords whose values `hdrcharset=BINARY` leaves as raw bytes (POSIX pax
 * "hdrcharset"). GNU tar also writes them as raw bytes without that record
 * when a name is not valid in the current locale.
 */
const PAX_BINARY_KEYWORDS = new Set(["path", "linkpath", "uname", "gname"]);

const SCHILY_XATTR_PREFIX = "SCHILY.xattr.";

/**
 * Parse pax extended-header records: `"<length> <key>=<value>\n"`, where
 * `length` counts the whole record in bytes. Values are UTF-8, except path,
 * linkpath, uname and gname, which may hold raw bytes; those that are not
 * UTF-8 are decoded as Latin-1 and named in `latin1`. `binary` tells whether
 * the header declared `hdrcharset=BINARY` for them.
 * Named SCHILY extended attributes carry opaque bytes and are not inventoried.
 */
export const parsePaxRecords = (
  bytes: Uint8Array,
):
  | {
      readonly records: TarPaxRecords;
      readonly latin1: readonly string[];
      readonly binary: boolean;
    }
  | { readonly reason: string } => {
  const values: [string, Uint8Array][] = [];
  const error = walkPaxRecords(bytes, (key, value) => {
    const keyword = Buffer.from(key).toString("utf8");
    // libarchive's SCHILY representation stores the attribute value verbatim.
    // Framing has already been checked; the inventory does not restore xattrs.
    if (
      keyword.startsWith(SCHILY_XATTR_PREFIX) &&
      keyword.length > SCHILY_XATTR_PREFIX.length &&
      !key.includes(0) &&
      isStrictUtf8(key)
    )
      return;
    values.push([keyword, value]);
  });
  if (error !== undefined) return { reason: error.reason };
  const binary = values.some(
    ([key, value]) =>
      key === "hdrcharset" &&
      Buffer.from(value).toString("latin1") === "BINARY",
  );
  const records = new Map<string, string>();
  const latin1 = new Set<string>();
  for (const [key, value] of values) {
    if (isStrictUtf8(value)) {
      records.set(key, Buffer.from(value).toString("utf8"));
      latin1.delete(key);
      continue;
    }
    if (!PAX_BINARY_KEYWORDS.has(key))
      return { reason: "pax record value is not UTF-8" };
    records.set(key, Buffer.from(value).toString("latin1"));
    latin1.add(key);
  }
  return { records, latin1: [...latin1], binary };
};

/** Number of whole blocks that hold `size` data bytes. */
export const tarPaddedSize = (size: number): number =>
  Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;

/** A directory header, including an old regular header whose name ends in `/`. */
export const isTarDirectoryHeader = (flag: number, name: string): boolean =>
  flag === TAR_TYPEFLAGS.directory || (flag === 0 && name.endsWith("/"));

/** Typeflags POSIX ustar records without data blocks, besides directories. */
const HEADER_ONLY_TYPEFLAGS: ReadonlySet<number> = new Set([
  TAR_TYPEFLAGS.symlink,
  TAR_TYPEFLAGS.characterDevice,
  TAR_TYPEFLAGS.blockDevice,
  TAR_TYPEFLAGS.fifo,
]);

/**
 * Data bytes stored after a member header. POSIX ustar stores none for
 * symbolic links, devices, directories and FIFOs, whose size field may still
 * be nonzero, so the next header follows at once. Hard links keep their size:
 * pax interchange archives may store a body for them.
 */
export const tarStoredDataBytes = (
  flag: number,
  name: string,
  size: number,
): number =>
  isTarDirectoryHeader(flag, name) || HEADER_ONLY_TYPEFLAGS.has(flag)
    ? 0
    : size;
