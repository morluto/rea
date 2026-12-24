import { constants as zlibConstants, inflateRawSync } from "node:zlib";

import { bufferView } from "./binaryContainer.js";
import { isStrictUtf8 } from "./strictUtf8.js";

export const TAR_BLOCK_BYTES = 512;

const TAR_MAGIC_OFFSET = 257;
const TAR_MAGIC = "ustar";
const TAR_CHECKSUM_OFFSET = 148;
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

export const tarHeaderChecksumMatches = (block: Uint8Array): boolean => {
  if (block.length < TAR_BLOCK_BYTES) return false;
  const declared = parseTarNumber(
    block.subarray(
      TAR_CHECKSUM_OFFSET,
      TAR_CHECKSUM_OFFSET + TAR_CHECKSUM_BYTES,
    ),
  );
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

export interface TarRawHeaderBlock {
  readonly dialect: TarHeaderDialect | undefined;
  readonly name: Uint8Array;
  readonly mode: bigint | undefined;
  readonly uid: bigint | undefined;
  readonly gid: bigint | undefined;
  readonly size: bigint | undefined;
  readonly mtime: bigint | undefined;
  readonly typeflag: number;
  readonly linkname: Uint8Array;
  readonly uname: Uint8Array;
  readonly gname: Uint8Array;
}

export type TarRawHeaderParse =
  | { readonly state: "header"; readonly header: TarRawHeaderBlock }
  | { readonly state: "zero" }
  | { readonly state: "invalid"; readonly reason: string };

export const readTarHeaderFields = (block: Uint8Array): TarRawHeaderParse => {
  if (block.length !== TAR_BLOCK_BYTES)
    return { state: "invalid", reason: "header block is incomplete" };
  if (isZeroBlock(block)) return { state: "zero" };
  if (!tarHeaderChecksumMatches(block))
    return { state: "invalid", reason: "header checksum does not match" };
  const dialect = tarHeaderDialect(block);
  const number = (offset: number, length: number) =>
    parseTarNumber(block.subarray(offset, offset + length));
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
      mode: number(100, 8),
      uid: number(108, 8),
      gid: number(116, 8),
      size: number(124, 12),
      mtime: number(136, 12),
      typeflag: block[156]!,
      linkname: fieldBytes(block, 157, 100),
      uname: fieldBytes(block, 265, 32),
      gname: fieldBytes(block, 297, 32),
    },
  };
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

export const parseTarHeaderBlock = (block: Uint8Array): TarHeaderParse => {
  if (block.length !== TAR_BLOCK_BYTES)
    return { state: "invalid", reason: "header block is incomplete" };
  if (isZeroBlock(block)) return { state: "zero" };
  if (tarHeaderDialect(block) === undefined)
    return {
      state: "invalid",
      reason:
        "header has no ustar magic (pre-POSIX v7 headers are unsupported)",
    };
  const parsed = readTarHeaderFields(block);
  if (parsed.state !== "header") return parsed;
  const { header } = parsed;
  if (
    header.dialect === undefined ||
    header.mode === undefined ||
    header.uid === undefined ||
    header.gid === undefined ||
    header.size === undefined ||
    header.mtime === undefined ||
    header.mode < 0n ||
    header.uid < 0n ||
    header.gid < 0n ||
    header.size < 0n
  )
    return { state: "invalid", reason: "header has a malformed numeric field" };
  return {
    state: "header",
    header: {
      ...header,
      dialect: header.dialect,
      mode: Number(header.mode & 0o7777n),
      uid: header.uid,
      gid: header.gid,
      size: header.size,
      mtime: header.mtime,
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
    const first = gzipHeaderBytes(prefix);
    if (first === undefined) return false;
    const window = prefix.subarray(0, first + GZIP_TAR_PROBE_INPUT_BYTES);
    const inflated: Buffer[] = [];
    let produced = 0;
    let offset = 0;
    while (produced < TAR_BLOCK_BYTES) {
      const header = gzipHeaderBytes(window.subarray(offset));
      if (header === undefined) break;
      const data = window.subarray(offset + header);
      const { buffer, engine } = inflateRawSync(data, {
        finishFlush: zlibConstants.Z_SYNC_FLUSH,
        info: true,
        maxOutputLength: GZIP_TAR_PROBE_OUTPUT_BYTES - produced,
      }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
      inflated.push(buffer);
      produced += buffer.length;
      if (engine.bytesWritten >= data.length) break;
      offset += header + engine.bytesWritten + GZIP_MEMBER_TRAILER_BYTES;
    }
    return hasTarHeader(Buffer.concat(inflated, produced));
  } catch {
    return false;
  }
};

export const hasTruncatedTarHeader = (
  prefix: Uint8Array,
  fileSize: number,
): boolean =>
  prefix.length === fileSize &&
  fileSize < TAR_BLOCK_BYTES &&
  tarHeaderDialect(prefix) !== undefined;

export const recognizeTarPrefix = (
  prefix: Uint8Array,
):
  | { readonly state: "recognized"; readonly compression: "none" | "gzip" }
  | { readonly state: "refused"; readonly reason: string }
  | undefined => {
  const block =
    prefix.length >= TAR_BLOCK_BYTES && tarHeaderDialect(prefix) !== undefined
      ? parseTarHeaderBlock(prefix.subarray(0, TAR_BLOCK_BYTES))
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

const PAX_BINARY_KEYWORDS = new Set(["path", "linkpath", "uname", "gname"]);

const SCHILY_XATTR_PREFIX = "SCHILY.xattr.";

export const parsePaxRecords = (
  bytes: Uint8Array,
):
  | {
      readonly records: TarPaxRecords;
      readonly latin1: readonly string[];
      readonly binary: boolean;
    }
  | { readonly reason: string } => {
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
    if (!utf8 && !PAX_BINARY_KEYWORDS.has(keyword)) {
      invalidValue = true;
      return;
    }
    const text = bufferView(value).toString(utf8 ? "utf8" : "latin1");
    records.set(keyword, text);
    if (utf8) latin1.delete(keyword);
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

export type TarExtensionTypeflag =
  | typeof TAR_TYPEFLAGS.paxLocal
  | typeof TAR_TYPEFLAGS.paxGlobal
  | typeof TAR_TYPEFLAGS.gnuLongName
  | typeof TAR_TYPEFLAGS.gnuLongLink;

export const isTarExtensionTypeflag = (
  flag: number,
): flag is TarExtensionTypeflag =>
  flag === TAR_TYPEFLAGS.paxLocal ||
  flag === TAR_TYPEFLAGS.paxGlobal ||
  flag === TAR_TYPEFLAGS.gnuLongName ||
  flag === TAR_TYPEFLAGS.gnuLongLink;

const parsePaxDecimal = (value: string | undefined): bigint | undefined =>
  value !== undefined && /^[0-9]+$/u.test(value) ? BigInt(value) : undefined;

const parsePaxSeconds = (value: string | undefined): bigint | undefined =>
  value !== undefined && /^-?[0-9]+(?:\.[0-9]+)?$/u.test(value)
    ? BigInt(value.split(".")[0]!)
    : undefined;

const MAX_SAFE_TAR_NUMBER = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_TAR_NUMBER = BigInt(Number.MIN_SAFE_INTEGER);

export const tarSafeSignedInt = (value: bigint | undefined): number | null =>
  value !== undefined &&
  value >= MIN_SAFE_TAR_NUMBER &&
  value <= MAX_SAFE_TAR_NUMBER
    ? Number(value)
    : null;

export const tarSafeNonNegativeInt = (
  value: bigint | undefined,
): number | null =>
  value !== undefined && value >= 0n && value <= MAX_SAFE_TAR_NUMBER
    ? Number(value)
    : null;

export const tarSafeByteCount = (value: bigint | undefined): number | null => {
  const count = tarSafeNonNegativeInt(value);
  return count !== null && tarPaddedSize(count) <= Number.MAX_SAFE_INTEGER
    ? count
    : null;
};

type CachedPaxBigInt = { readonly value: bigint } | "invalid" | undefined;

const cachePaxBigInt = (
  value: string | undefined,
  parse: (text: string | undefined) => bigint | undefined,
): CachedPaxBigInt => {
  if (value === undefined) return undefined;
  const parsed = parse(value);
  return parsed === undefined ? "invalid" : { value: parsed };
};

export type TarDeclaredSizeResult =
  | {
      readonly ok: true;
      readonly value: bigint;
      readonly source: "pax" | "header";
    }
  | {
      readonly ok: false;
      readonly error: "invalid-pax-size" | "invalid-header-size";
    };

export class TarExtensionState {
  readonly #global = new Map<string, string>();
  readonly #globalNonUtf8 = new Set<string>();
  #globalSparseKeywords = 0;
  #globalSize: CachedPaxBigInt;
  #globalUid: CachedPaxBigInt;
  #globalGid: CachedPaxBigInt;
  #globalMtime: CachedPaxBigInt;
  #local: TarPaxRecords | undefined;
  #localNonUtf8: ReadonlySet<string> | undefined;
  #longName: Uint8Array | undefined;
  #longLink: Uint8Array | undefined;
  #pendingOffset: number | undefined;

  get globalRecords(): TarPaxRecords {
    return this.#global;
  }

  get longName(): Uint8Array | undefined {
    return this.#longName;
  }

  get longLink(): Uint8Array | undefined {
    return this.#longLink;
  }

  get hasPendingPerFileExtension(): boolean {
    return (
      this.#local !== undefined ||
      this.#longName !== undefined ||
      this.#longLink !== undefined
    );
  }

  get pendingPerFileOffset(): number | undefined {
    return this.#pendingOffset;
  }

  isRepeatedPerFileExtension(typeflag: number): boolean {
    return (
      (typeflag === TAR_TYPEFLAGS.paxLocal && this.#local !== undefined) ||
      (typeflag === TAR_TYPEFLAGS.gnuLongName &&
        this.#longName !== undefined) ||
      (typeflag === TAR_TYPEFLAGS.gnuLongLink && this.#longLink !== undefined)
    );
  }

  applyGnuLong(
    typeflag:
      | typeof TAR_TYPEFLAGS.gnuLongName
      | typeof TAR_TYPEFLAGS.gnuLongLink,
    payload: Uint8Array,
    headerOffset: number,
  ): void {
    const end = payload.indexOf(0);
    const value = end === -1 ? payload : payload.subarray(0, end);
    if (typeflag === TAR_TYPEFLAGS.gnuLongName) this.#longName = value;
    else this.#longLink = value;
    this.#pendingOffset = headerOffset;
  }

  applyLocalPax(
    records: TarPaxRecords,
    headerOffset: number,
    nonUtf8Keys?: ReadonlySet<string>,
  ): void {
    this.#local = records;
    this.#localNonUtf8 = nonUtf8Keys;
    this.#pendingOffset = headerOffset;
  }

  applyGlobalPax(
    records: TarPaxRecords,
    nonUtf8Keys?: ReadonlySet<string>,
  ): void {
    for (const [key, value] of records) {
      if (key.startsWith("GNU.sparse."))
        this.#globalSparseKeywords +=
          Number(value !== "") - Number(this.#global.has(key));
      if (value === "") {
        this.#global.delete(key);
        this.#globalNonUtf8.delete(key);
      } else {
        this.#global.set(key, value);
        if (nonUtf8Keys?.has(key) === true) this.#globalNonUtf8.add(key);
        else this.#globalNonUtf8.delete(key);
      }
      if (key === "size")
        this.#globalSize = cachePaxBigInt(
          this.#global.get("size"),
          parsePaxDecimal,
        );
      else if (key === "uid")
        this.#globalUid = cachePaxBigInt(
          this.#global.get("uid"),
          parsePaxDecimal,
        );
      else if (key === "gid")
        this.#globalGid = cachePaxBigInt(
          this.#global.get("gid"),
          parsePaxDecimal,
        );
      else if (key === "mtime")
        this.#globalMtime = cachePaxBigInt(
          this.#global.get("mtime"),
          parsePaxSeconds,
        );
    }
  }

  paxValue(key: string): string | undefined {
    const value = this.#local?.get(key);
    return value === "" ? undefined : (value ?? this.#global.get(key));
  }

  inheritedGlobalValue(key: string): string | undefined {
    return this.#local?.has(key) === true ? undefined : this.#global.get(key);
  }

  isPaxNonUtf8(key: string): boolean {
    if (this.#local?.has(key) === true)
      return (
        this.#local.get(key) !== "" && this.#localNonUtf8?.has(key) === true
      );
    return this.#globalNonUtf8.has(key);
  }

  hasSparsePax(): boolean {
    let remaining = this.#globalSparseKeywords;
    if (this.#local !== undefined)
      for (const [key, value] of this.#local) {
        if (!key.startsWith("GNU.sparse.")) continue;
        if (value !== "") return true;
        if (this.#global.has(key)) remaining--;
      }
    return remaining > 0;
  }

  #cachedGlobal(key: "size" | "uid" | "gid" | "mtime"): CachedPaxBigInt {
    switch (key) {
      case "size":
        return this.#globalSize;
      case "uid":
        return this.#globalUid;
      case "gid":
        return this.#globalGid;
      case "mtime":
        return this.#globalMtime;
    }
  }

  #resolvePaxNumber(
    key: "size" | "uid" | "gid" | "mtime",
    parse: (text: string | undefined) => bigint | undefined,
  ): CachedPaxBigInt {
    if (this.#local?.has(key) === true) {
      const value = this.#local.get(key)!;
      if (value === "") return undefined;
      return cachePaxBigInt(value, parse);
    }
    return this.#cachedGlobal(key);
  }

  invalidPaxNumberField(): "size" | "uid" | "gid" | "mtime" | undefined {
    for (const key of ["size", "uid", "gid"] as const)
      if (this.#resolvePaxNumber(key, parsePaxDecimal) === "invalid")
        return key;
    if (this.#resolvePaxNumber("mtime", parsePaxSeconds) === "invalid")
      return "mtime";
    return undefined;
  }

  resolveDeclaredSize(
    typeflag: number,
    headerSize: bigint | undefined,
  ): TarDeclaredSizeResult {
    if (!isTarExtensionTypeflag(typeflag)) {
      const paxSize = this.#resolvePaxNumber("size", parsePaxDecimal);
      if (paxSize === "invalid")
        return { ok: false, error: "invalid-pax-size" };
      if (paxSize !== undefined)
        return { ok: true, value: paxSize.value, source: "pax" };
    }
    if (headerSize === undefined || headerSize < 0n)
      return { ok: false, error: "invalid-header-size" };
    return { ok: true, value: headerSize, source: "header" };
  }

  resolveUid(headerUid: bigint | undefined): bigint | undefined {
    const paxUid = this.#resolvePaxNumber("uid", parsePaxDecimal);
    return paxUid !== undefined && paxUid !== "invalid"
      ? paxUid.value
      : headerUid;
  }

  resolveGid(headerGid: bigint | undefined): bigint | undefined {
    const paxGid = this.#resolvePaxNumber("gid", parsePaxDecimal);
    return paxGid !== undefined && paxGid !== "invalid"
      ? paxGid.value
      : headerGid;
  }

  resolveMtime(headerMtime: bigint | undefined): bigint | undefined {
    const paxMtime = this.#resolvePaxNumber("mtime", parsePaxSeconds);
    return paxMtime !== undefined && paxMtime !== "invalid"
      ? paxMtime.value
      : headerMtime;
  }

  consumeMember(): void {
    this.#local = undefined;
    this.#localNonUtf8 = undefined;
    this.#longName = undefined;
    this.#longLink = undefined;
    this.#pendingOffset = undefined;
  }
}
