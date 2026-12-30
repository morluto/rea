import { constants as zlibConstants, inflateRawSync } from "node:zlib";

import { bufferView } from "./binaryContainer.js";
import { isStrictUtf8 } from "./strictUtf8.js";

export const TAR_BLOCK_BYTES = 512;

const TAR_MAGIC_OFFSET = 257;
const TAR_MAGIC = "ustar";
const TAR_CHECKSUM_OFFSET = 148;
const TAR_TYPEFLAG_OFFSET = 156;
const TAR_CHECKSUM_BYTES = 8;
const SAFE_OCTAL_PREFIX_DIGITS = 17;

/** RFC 1952 member header: ID1, ID2 and CM 8 (deflate). */
export const hasGzipMagic = (prefix: Uint8Array): boolean =>
  prefix.length >= 3 &&
  prefix[0] === 0x1f &&
  prefix[1] === 0x8b &&
  prefix[2] === 0x08;

export type TarHeaderDialect = "ustar" | "gnu";

export const tarHeaderDialect = (
  block: Uint8Array,
): TarHeaderDialect | undefined => {
  const suffix = TAR_MAGIC_OFFSET + TAR_MAGIC.length;
  if (block.length <= suffix) return undefined;
  for (let index = 0; index < TAR_MAGIC.length; index++) {
    if (block[TAR_MAGIC_OFFSET + index] !== TAR_MAGIC.charCodeAt(index))
      return undefined;
  }
  if (block[suffix] === 0) return "ustar";
  if (
    block[suffix] === 0x20 &&
    block[suffix + 1] === 0x20 &&
    block[suffix + 2] === 0
  )
    return "gnu";
  return undefined;
};

export const isZeroBlock = (block: Uint8Array): boolean =>
  block.every((byte) => byte === 0);

const tarChecksumField = (block: Uint8Array) =>
  block.subarray(TAR_CHECKSUM_OFFSET, TAR_CHECKSUM_OFFSET + TAR_CHECKSUM_BYTES);

export const tarHeaderChecksumMatches = (block: Uint8Array): boolean => {
  if (block.length < TAR_BLOCK_BYTES) return false;
  const declared = parseTarNumber(tarChecksumField(block));
  if (declared === undefined) return false;
  let unsigned = TAR_CHECKSUM_BYTES * 0x20;
  let highBitBytes = 0;
  for (let index = 0; index < TAR_CHECKSUM_OFFSET; index++) {
    const byte = block[index]!;
    unsigned += byte;
    highBitBytes += byte >>> 7;
  }
  for (
    let index = TAR_CHECKSUM_OFFSET + TAR_CHECKSUM_BYTES;
    index < TAR_BLOCK_BYTES;
    index++
  ) {
    const byte = block[index]!;
    unsigned += byte;
    highBitBytes += byte >>> 7;
  }
  const signed = unsigned - highBitBytes * 0x100;
  return declared === BigInt(unsigned) || declared === BigInt(signed);
};

export const parseTarNumber = (field: Uint8Array): bigint | undefined => {
  if (field.length === 0) return undefined;
  if ((field[0]! & 0x80) !== 0) {
    let value = BigInt(field[0]! & 0x7f);
    for (let index = 1; index < field.length; index++)
      value = (value << 8n) | BigInt(field[index]!);
    const bits = BigInt(field.length * 8 - 1);
    return (field[0]! & 0x40) === 0 ? value : value - (1n << bits);
  }
  let index = 0;
  while (index < field.length && field[index] === 0x20) index++;
  const prefixEnd = Math.min(index + SAFE_OCTAL_PREFIX_DIGITS, field.length);
  let prefix = 0;
  for (; index < prefixEnd; index++) {
    const digit = field[index]! - 0x30;
    if (digit < 0 || digit > 7) break;
    prefix = prefix * 8 + digit;
  }
  let value = BigInt(prefix);
  if (index === prefixEnd) {
    for (; index < field.length; index++) {
      const digit = field[index]! - 0x30;
      if (digit < 0 || digit > 7) break;
      value = value * 8n + BigInt(digit);
    }
  }
  for (; index < field.length; index++)
    if (field[index] !== 0 && field[index] !== 0x20) return undefined;
  return value;
};

const fieldBytes = (block: Uint8Array, offset: number, length: number) => {
  const field = block.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end);
};

export interface TarHeaderBlock {
  readonly dialect: TarHeaderDialect;
  readonly name: Uint8Array;
  readonly mode: number;
  readonly uid: bigint;
  readonly gid: bigint;
  readonly size: bigint;
  readonly mtime: bigint;
  readonly typeflag: number;
  readonly linkname: Uint8Array;
  readonly uname: Uint8Array;
  readonly gname: Uint8Array;
}

export type TarHeaderParse =
  | { readonly state: "header"; readonly header: TarHeaderBlock }
  | { readonly state: "zero" }
  | { readonly state: "invalid"; readonly reason: string };

const tarHeaderNumbers = (block: Uint8Array) => {
  const number = (offset: number, length: number) =>
    parseTarNumber(block.subarray(offset, offset + length));
  const mode = number(100, 8);
  const uid = number(108, 8);
  const gid = number(116, 8);
  const size = number(124, 12);
  const mtime = number(136, 12);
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
    return undefined;
  return { mode: Number(mode & 0o7777n), uid, gid, size, mtime };
};

const isGnuVolumeLabelBlock = (block: Uint8Array): boolean =>
  block[TAR_TYPEFLAG_OFFSET] === TAR_TYPEFLAGS.gnuVolumeLabel &&
  isZeroBlock(block.subarray(TAR_MAGIC_OFFSET, TAR_BLOCK_BYTES)) &&
  tarHeaderChecksumMatches(block);

const tarBlockDialect = (block: Uint8Array): TarHeaderDialect | undefined =>
  tarHeaderDialect(block) ?? (isGnuVolumeLabelBlock(block) ? "gnu" : undefined);

export const parseTarHeaderBlock = (block: Uint8Array): TarHeaderParse => {
  if (block.length !== TAR_BLOCK_BYTES)
    return { state: "invalid", reason: "header block is incomplete" };
  if (isZeroBlock(block)) return { state: "zero" };
  const dialect = tarBlockDialect(block);
  if (dialect === undefined)
    return {
      state: "invalid",
      reason:
        "header has no ustar magic (pre-POSIX v7 headers are unsupported)",
    };
  if (!tarHeaderChecksumMatches(block))
    return { state: "invalid", reason: "header checksum does not match" };
  const numbers = tarHeaderNumbers(block);
  if (numbers === undefined)
    return { state: "invalid", reason: "header has a malformed numeric field" };
  const name = fieldBytes(block, 0, 100);
  const prefix = dialect === "ustar" ? fieldBytes(block, 345, 155) : undefined;
  return {
    state: "header",
    header: {
      dialect,
      name:
        prefix === undefined || prefix.length === 0
          ? name
          : Buffer.concat([prefix, Buffer.from("/"), name]),
      ...numbers,
      typeflag: block[TAR_TYPEFLAG_OFFSET]!,
      linkname: fieldBytes(block, 157, 100),
      uname: fieldBytes(block, 265, 32),
      gname: fieldBytes(block, 297, 32),
    },
  };
};

const hasTarHeader = (prefix: Uint8Array): boolean =>
  prefix.length >= TAR_BLOCK_BYTES &&
  parseTarHeaderBlock(prefix.subarray(0, TAR_BLOCK_BYTES)).state === "header";

const GZIP_RESERVED_HEADER_FLAGS = 0xe0;
const GZIP_TAR_PROBE_INPUT_BYTES = 2048;
const GZIP_TAR_PROBE_OUTPUT_BYTES = 4 * 1024 * 1024;

// Keep the same ceiling as a member with a maximal RFC 1952 XLEN.
const MAX_GZIP_TAR_PROBE_BYTES = 12 + 0xffff + GZIP_TAR_PROBE_INPUT_BYTES;

const gzipMemberFlags = (prefix: Uint8Array): number | undefined => {
  if (prefix.length < 10 || !hasGzipMagic(prefix)) return undefined;
  const flags = prefix[3]!;
  return (flags & GZIP_RESERVED_HEADER_FLAGS) === 0 ? flags : undefined;
};

const gzipHeaderBytes = (
  prefix: Uint8Array,
  flags = gzipMemberFlags(prefix),
): number | undefined => {
  if (flags === undefined) return undefined;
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
  if (prefix.length < 12) return 0;
  const flags = gzipMemberFlags(prefix);
  if (flags === undefined) return 0;
  if ((flags & 0x18) !== 0) {
    const header = gzipHeaderBytes(prefix, flags);
    return header === undefined
      ? MAX_GZIP_TAR_PROBE_BYTES
      : Math.min(header + GZIP_TAR_PROBE_INPUT_BYTES, MAX_GZIP_TAR_PROBE_BYTES);
  }
  if ((flags & 0x4) === 0) return 0;
  return 12 + (prefix[10]! | (prefix[11]! << 8)) + GZIP_TAR_PROBE_INPUT_BYTES;
};

/** RFC 1952 member trailer: CRC32 and ISIZE. */
const GZIP_MEMBER_TRAILER_BYTES = 8;

export const hasGzipTarPrefix = (prefix: Uint8Array): boolean => {
  try {
    const window = prefix.subarray(0, MAX_GZIP_TAR_PROBE_BYTES);
    const inflated: Buffer[] = [];
    let produced = 0;
    let offset = 0;
    let remainingInput = GZIP_TAR_PROBE_INPUT_BYTES;
    while (produced < TAR_BLOCK_BYTES && remainingInput > 0) {
      const header = gzipHeaderBytes(window.subarray(offset));
      if (header === undefined) break;
      // Optional framing can appear on any member, even when the first tar
      // block is split. Charge only compressed payload against the input cap.
      const payload = offset + header;
      const data = window.subarray(payload, payload + remainingInput);
      const { buffer, engine } = inflateRawSync(data, {
        finishFlush: zlibConstants.Z_SYNC_FLUSH,
        info: true,
        maxOutputLength: GZIP_TAR_PROBE_OUTPUT_BYTES - produced,
      }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
      inflated.push(buffer);
      produced += buffer.length;
      if (engine.bytesWritten >= data.length) break;
      remainingInput -= engine.bytesWritten;
      offset = payload + engine.bytesWritten + GZIP_MEMBER_TRAILER_BYTES;
    }
    return hasTarHeader(Buffer.concat(inflated, produced));
  } catch {
    return false;
  }
};

export const hasTarMarkerInShortFile = (
  prefix: Uint8Array,
  fileSize: number,
): boolean =>
  prefix.length === fileSize &&
  fileSize < TAR_BLOCK_BYTES &&
  tarHeaderDialect(prefix) !== undefined;

export const hasTruncatedTarHeader = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => {
  if (!hasTarMarkerInShortFile(prefix, fileSize)) return false;
  const checksum = tarChecksumField(prefix);
  return (
    checksum.some((byte) => byte !== 0 && byte !== 0x20) &&
    parseTarNumber(checksum) !== undefined &&
    tarHeaderNumbers(prefix) !== undefined
  );
};

export const recognizeTarPrefix = (
  prefix: Uint8Array,
):
  | { readonly state: "recognized"; readonly compression: "none" | "gzip" }
  | { readonly state: "refused"; readonly reason: string }
  | undefined => {
  const first = prefix.subarray(0, TAR_BLOCK_BYTES);
  const block =
    first.length === TAR_BLOCK_BYTES && tarBlockDialect(first) !== undefined
      ? parseTarHeaderBlock(first)
      : undefined;
  if (block?.state === "header")
    return { state: "recognized", compression: "none" };
  if (hasGzipTarPrefix(prefix))
    return { state: "recognized", compression: "gzip" };
  return block?.state === "invalid"
    ? { state: "refused", reason: `tar first ${block.reason}` }
    : undefined;
};

export const TAR_TYPEFLAGS = {
  regular: [0x30, 0x00, 0x37],
  hardLink: 0x31,
  symlink: 0x32,
  characterDevice: 0x33,
  blockDevice: 0x34,
  directory: 0x35,
  fifo: 0x36,
  paxLocal: 0x78,
  solarisExtended: 0x58,
  paxGlobal: 0x67,
  gnuLongName: 0x4c,
  gnuLongLink: 0x4b,
  gnuVolumeLabel: 0x56,
  gnuDumpDirectory: 0x44,
  gnuSparse: 0x53,
} as const;

export const canonicalTarTypeflag = (flag: number): number =>
  flag === TAR_TYPEFLAGS.solarisExtended ? TAR_TYPEFLAGS.paxLocal : flag;

export type TarPaxRecords = ReadonlyMap<string, string>;

export const sparsePaxDialect = (
  key: string,
): "GNU" | "SCHILY" | "SUN" | undefined => {
  if (key.startsWith("GNU.sparse.")) return "GNU";
  if (key === "SCHILY.realsize") return "SCHILY";
  if (key === "SUN.holesdata") return "SUN";
  return undefined;
};

export interface TarPaxRecordError {
  readonly offset: number;
  readonly reason: string;
}

export const walkPaxRecords = (
  bytes: Uint8Array,
  onRecord: (key: Uint8Array, value: Uint8Array, stop: () => void) => void,
): TarPaxRecordError | undefined => {
  const view = bufferView(bytes);
  let offset = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  while (offset < bytes.length) {
    if (bytes[offset] === 0 && bytes.subarray(offset).every((b) => b === 0))
      break;
    const space = bytes.indexOf(0x20, offset);
    if (space === -1 || space - offset > 20)
      return { offset, reason: "pax record has no length field" };
    const lengthText = view.toString("latin1", offset, space);
    if (!/^0*[1-9][0-9]*$/u.test(lengthText))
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

const PAX_BINARY_KEYWORDS = new Set([
  "path",
  "linkpath",
  "uname",
  "gname",
  "GNU.sparse.name",
]);

const PAX_UNINTERPRETED_KEYWORDS = new Set([
  "GNU.dumpdir",
  "GNU.volume.filename",
  "GNU.volume.label",
]);

const SCHILY_XATTR_PREFIX = "SCHILY.xattr.";

export interface TarPaxHeader {
  readonly records: TarPaxRecords;
  readonly latin1: readonly string[];
  readonly binary: boolean;
}

export const parsePaxRecords = (
  bytes: Uint8Array,
): TarPaxHeader | { readonly reason: string } => {
  const records = new Map<string, string>();
  const latin1 = new Set<string>();
  let binary = false;
  let invalidValue = false;
  const error = walkPaxRecords(bytes, (key, value) => {
    if (invalidValue) return;
    const keyword = bufferView(key).toString("utf8");
    if (
      keyword.startsWith(SCHILY_XATTR_PREFIX) &&
      keyword.length > SCHILY_XATTR_PREFIX.length &&
      !key.includes(0) &&
      isStrictUtf8(key)
    )
      return;
    const utf8 = isStrictUtf8(value);
    const uninterpreted = PAX_UNINTERPRETED_KEYWORDS.has(keyword);
    if (!utf8 && !uninterpreted && !PAX_BINARY_KEYWORDS.has(keyword)) {
      invalidValue = true;
      return;
    }
    const text = bufferView(value).toString(utf8 ? "utf8" : "latin1");
    records.set(keyword, text);
    if (utf8 || uninterpreted) latin1.delete(keyword);
    else latin1.add(keyword);
    if (keyword === "hdrcharset") binary = text === "BINARY";
  });
  if (error !== undefined) return { reason: error.reason };
  if (invalidValue) return { reason: "pax record value is not UTF-8" };
  return { records, latin1: [...latin1], binary };
};

export const tarPaddedSize = (size: number): number =>
  Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;

export const isTarDirectoryHeader = (flag: number, name: string): boolean =>
  flag === TAR_TYPEFLAGS.directory || (flag === 0 && name.endsWith("/"));

const HEADER_ONLY_TYPEFLAGS: ReadonlySet<number> = new Set([
  TAR_TYPEFLAGS.symlink,
  TAR_TYPEFLAGS.characterDevice,
  TAR_TYPEFLAGS.blockDevice,
  TAR_TYPEFLAGS.fifo,
]);

export const tarStoredDataBytes = (
  flag: number,
  name: string,
  size: number,
): number =>
  isTarDirectoryHeader(flag, name) || HEADER_ONLY_TYPEFLAGS.has(flag)
    ? 0
    : size;
