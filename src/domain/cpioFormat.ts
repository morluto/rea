import { inflateGzipProbe } from "./gzipMember.js";

/**
 * cpio archive headers: the SVR4 "new ASCII" (`newc`, magic `070701`) and its
 * checksummed form (`crc`, `070702`), and the POSIX.1 portable ASCII (`odc`,
 * `070707`) layouts described in cpio(5) and, for Linux initramfs, in
 * `Documentation/driver-api/early-userspace/buffer-format.rst`. Each member is
 * a header, its NUL-terminated name and its data; an archive ends with a
 * member named `TRAILER!!!`. Only headers are interpreted here.
 */
export type CpioDialect = "newc" | "crc" | "odc";

const CPIO_MAGIC_BYTES = 6;
const MAGIC_DIALECTS: ReadonlyMap<string, CpioDialect> = new Map([
  ["070701", "newc"],
  ["070702", "crc"],
  ["070707", "odc"],
]);

/** Name of the member that ends an archive. */
export const CPIO_TRAILER_NAME = "TRAILER!!!";

/** Fixed header bytes: thirteen 8-digit hex fields, or eleven octal fields. */
export const cpioHeaderBytes = (dialect: CpioDialect): number =>
  dialect === "odc" ? 76 : 110;

/** The longest fixed header, the most a recognizer needs to read. */
export const CPIO_MAX_HEADER_BYTES = 110;

/** The dialect named by a header's leading magic. */
export const cpioDialect = (bytes: Uint8Array): CpioDialect | undefined =>
  bytes.length < CPIO_MAGIC_BYTES
    ? undefined
    : MAGIC_DIALECTS.get(
        Buffer.from(bytes.buffer, bytes.byteOffset, CPIO_MAGIC_BYTES).toString(
          "latin1",
        ),
      );

/** One fixed cpio header, before its name and data. */
export interface CpioHeader {
  readonly dialect: CpioDialect;
  readonly inode: number;
  /** The whole `st_mode`, file type bits included. */
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly nlink: number;
  readonly mtime: number;
  readonly fileSize: number;
  /** Device of the member's own file system; for odc the single `dev` field. */
  readonly devMajor: number;
  readonly devMinor: number;
  /** Device a special file denotes; for odc the single `rdev` field. */
  readonly rdevMajor: number;
  readonly rdevMinor: number;
  /** Name bytes including the terminating NUL. */
  readonly nameSize: number;
  /** The crc dialect's declared data checksum; null for newc and odc. */
  readonly checksum: number | null;
}

export type CpioHeaderParse =
  | { readonly state: "header"; readonly header: CpioHeader }
  | { readonly state: "invalid"; readonly reason: string };

/** A fixed-width numeric field: every byte a digit of `radix`. */
const parseField = (
  bytes: Uint8Array,
  offset: number,
  width: number,
  radix: 8 | 16,
): number | undefined => {
  let value = 0;
  for (let index = offset; index < offset + width; index++) {
    const byte = bytes[index]!;
    const digit =
      byte >= 0x30 && byte <= 0x39
        ? byte - 0x30
        : radix === 16 && byte >= 0x41 && byte <= 0x46
          ? byte - 0x37
          : radix === 16 && byte >= 0x61 && byte <= 0x66
            ? byte - 0x57
            : 99;
    if (digit >= radix) return undefined;
    value = value * radix + digit;
  }
  return value;
};

/** Field order of the newc and crc headers, each eight hex digits. */
const NEWC_FIELDS = [
  "inode",
  "mode",
  "uid",
  "gid",
  "nlink",
  "mtime",
  "fileSize",
  "devMajor",
  "devMinor",
  "rdevMajor",
  "rdevMinor",
  "nameSize",
  "checksum",
] as const;

/** Field offsets and widths of the odc header, each octal. */
const ODC_FIELDS = [
  ["dev", 6, 6],
  ["inode", 12, 6],
  ["mode", 18, 6],
  ["uid", 24, 6],
  ["gid", 30, 6],
  ["nlink", 36, 6],
  ["rdev", 42, 6],
  ["mtime", 48, 11],
  ["nameSize", 59, 6],
  ["fileSize", 65, 11],
] as const;

/** Decode one fixed header. `bytes` starts at the magic. */
export const parseCpioHeader = (bytes: Uint8Array): CpioHeaderParse => {
  const dialect = cpioDialect(bytes);
  if (dialect === undefined)
    return { state: "invalid", reason: "header has no cpio magic" };
  if (bytes.length < cpioHeaderBytes(dialect))
    return { state: "invalid", reason: "header is incomplete" };
  if (dialect === "odc") {
    const values = new Map<string, number>();
    for (const [name, offset, width] of ODC_FIELDS) {
      const value = parseField(bytes, offset, width, 8);
      if (value === undefined)
        return {
          state: "invalid",
          reason: `odc header field ${name} is not octal`,
        };
      values.set(name, value);
    }
    const header: CpioHeader = {
      dialect,
      inode: values.get("inode")!,
      mode: values.get("mode")!,
      uid: values.get("uid")!,
      gid: values.get("gid")!,
      nlink: values.get("nlink")!,
      mtime: values.get("mtime")!,
      fileSize: values.get("fileSize")!,
      devMajor: 0,
      devMinor: values.get("dev")!,
      rdevMajor: 0,
      rdevMinor: values.get("rdev")!,
      nameSize: values.get("nameSize")!,
      checksum: null,
    };
    return header.nameSize === 0
      ? { state: "invalid", reason: "header declares an empty name" }
      : { state: "header", header };
  }
  const values: number[] = [];
  for (const [index, name] of NEWC_FIELDS.entries()) {
    const value = parseField(bytes, CPIO_MAGIC_BYTES + index * 8, 8, 16);
    if (value === undefined)
      return {
        state: "invalid",
        reason: `${dialect} header field ${name} is not hexadecimal`,
      };
    values.push(value);
  }
  const field = (name: (typeof NEWC_FIELDS)[number]) =>
    values[NEWC_FIELDS.indexOf(name)]!;
  const header: CpioHeader = {
    dialect,
    inode: field("inode"),
    mode: field("mode"),
    uid: field("uid"),
    gid: field("gid"),
    nlink: field("nlink"),
    mtime: field("mtime"),
    fileSize: field("fileSize"),
    devMajor: field("devMajor"),
    devMinor: field("devMinor"),
    rdevMajor: field("rdevMajor"),
    rdevMinor: field("rdevMinor"),
    nameSize: field("nameSize"),
    // newc writers set the check field to zero and readers ignore it.
    checksum: dialect === "crc" ? field("checksum") : null,
  };
  return header.nameSize === 0
    ? { state: "invalid", reason: "header declares an empty name" }
    : { state: "header", header };
};

/** newc and crc align the name's end and the data's end to four bytes. */
const alignment = (dialect: CpioDialect): number => (dialect === "odc" ? 1 : 4);

/** Padding after the name, so that the data starts aligned. */
export const cpioNamePadding = (
  dialect: CpioDialect,
  nameSize: number,
): number => {
  const unit = alignment(dialect);
  const end = cpioHeaderBytes(dialect) + nameSize;
  return (unit - (end % unit)) % unit;
};

/** Padding after the data, so that the next header starts aligned. */
export const cpioDataPadding = (
  dialect: CpioDialect,
  dataBytes: number,
): number => {
  const unit = alignment(dialect);
  return (unit - (dataBytes % unit)) % unit;
};

/** `st_mode` file type bits (POSIX `S_IFMT`). */
const S_IFMT = 0o170000;
const FILE_TYPES = new Map([
  [0o100000, "file"],
  [0o040000, "directory"],
  [0o120000, "symlink"],
  [0o020000, "character-device"],
  [0o060000, "block-device"],
  [0o010000, "fifo"],
  [0o140000, "socket"],
] as const);

export type CpioFileType =
  | "file"
  | "directory"
  | "symlink"
  | "character-device"
  | "block-device"
  | "fifo"
  | "socket"
  | "unknown";

export const cpioFileType = (mode: number): CpioFileType =>
  FILE_TYPES.get((mode & S_IFMT) as 0o100000) ?? "unknown";

/**
 * Whether the bytes begin a header REA reads: a known magic with every
 * numeric field well formed and a name.
 */
export const hasCpioHeader = (prefix: Uint8Array): boolean =>
  parseCpioHeader(prefix).state === "header";

/** Plain or gzip-wrapped cpio, from a file's leading bytes. */
export const recognizeCpioPrefix = (
  prefix: Uint8Array,
): "none" | "gzip" | undefined => {
  if (hasCpioHeader(prefix)) return "none";
  const inflated = inflateGzipProbe(prefix);
  return inflated !== undefined && hasCpioHeader(inflated) ? "gzip" : undefined;
};

/**
 * Why leading bytes that carry a cpio magic are not a header REA reads, or
 * `undefined` when they carry no such magic or are a valid header.
 */
export const cpioHeaderRefusal = (prefix: Uint8Array): string | undefined => {
  const dialect = cpioDialect(prefix);
  if (dialect === undefined || prefix.length < cpioHeaderBytes(dialect))
    return undefined;
  const parsed = parseCpioHeader(prefix);
  return parsed.state === "invalid" ? `cpio first ${parsed.reason}` : undefined;
};
