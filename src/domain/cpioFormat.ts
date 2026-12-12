import { err, ok, type Result } from "./result.js";

/**
 * SVR4 "new ASCII" cpio (`newc`, magic 070701) and its checksum variant
 * (`crc`, magic 070702), as described in cpio(5) and in the Linux kernel's
 * initramfs buffer format
 * (Documentation/driver-api/early-userspace/buffer-format.rst).
 *
 * Each record is a 110-byte header of the magic and thirteen 8-digit
 * hexadecimal fields, the NUL-terminated name, padding to a 4-byte boundary,
 * then the member's bytes, again padded to a 4-byte boundary. The record
 * named `TRAILER!!!` ends an archive. The kernel accepts several archives in
 * one buffer, separated by zero bytes.
 */
export const CPIO_FORMAT = "cpio";
export const CPIO_NEWC_HEADER_BYTES = 110;
export const CPIO_TRAILER_NAME = "TRAILER!!!";
const MAGIC_BYTES = 6;
const FIELD_DIGITS = 8;

const VARIANTS = { "070701": "newc", "070702": "crc" } as const;
export type CpioVariant = (typeof VARIANTS)[keyof typeof VARIANTS];

/** Header fields in stored order after the magic. */
export const CPIO_NEWC_FIELDS = [
  "ino",
  "mode",
  "uid",
  "gid",
  "nlink",
  "mtime",
  "filesize",
  "devmajor",
  "devminor",
  "rdevmajor",
  "rdevminor",
  "namesize",
  "check",
] as const;
export type CpioNewcField = (typeof CPIO_NEWC_FIELDS)[number];

export type CpioNewcHeader = { readonly variant: CpioVariant } & {
  readonly [Field in CpioNewcField]: number;
};

const isHexDigit = (byte: number): boolean =>
  (byte >= 0x30 && byte <= 0x39) ||
  (byte >= 0x41 && byte <= 0x46) ||
  (byte >= 0x61 && byte <= 0x66);

/** The variant a record's magic names, or undefined for any other bytes. */
export const cpioNewcVariant = (bytes: Uint8Array): CpioVariant | undefined => {
  if (bytes.length < MAGIC_BYTES) return undefined;
  const magic = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    MAGIC_BYTES,
  ).toString("latin1");
  return Object.hasOwn(VARIANTS, magic)
    ? VARIANTS[magic as keyof typeof VARIANTS]
    : undefined;
};

/**
 * Whether a prefix starts with a newc or crc magic and every header digit
 * the prefix holds is hexadecimal. A shorter prefix is claimed on its magic;
 * the parser refuses the truncated header.
 */
export const hasCpioNewcHeader = (prefix: Uint8Array): boolean => {
  if (cpioNewcVariant(prefix) === undefined) return false;
  const end = Math.min(prefix.length, CPIO_NEWC_HEADER_BYTES);
  for (let index = MAGIC_BYTES; index < end; index++)
    if (!isHexDigit(prefix[index]!)) return false;
  return true;
};

/**
 * Parse one 110-byte header. A field that is not exactly eight hexadecimal
 * digits is refused by name; nothing about the record's type or extents is
 * interpreted here.
 */
export const readCpioNewcHeader = (
  bytes: Uint8Array,
): Result<CpioNewcHeader, "magic" | CpioNewcField> => {
  const variant = cpioNewcVariant(bytes);
  if (variant === undefined || bytes.length < CPIO_NEWC_HEADER_BYTES)
    return err("magic");
  const text = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    CPIO_NEWC_HEADER_BYTES,
  ).toString("latin1");
  const fields: Partial<Record<CpioNewcField, number>> = {};
  for (const [index, field] of CPIO_NEWC_FIELDS.entries()) {
    const start = MAGIC_BYTES + index * FIELD_DIGITS;
    const digits = text.slice(start, start + FIELD_DIGITS);
    if (!/^[0-9A-Fa-f]{8}$/u.test(digits)) return err(field);
    fields[field] = Number.parseInt(digits, 16);
  }
  return ok({ variant, ...(fields as Record<CpioNewcField, number>) });
};

/** The next 4-byte boundary at or after `offset`. */
export const cpioAligned = (offset: number): number =>
  offset + ((4 - (offset % 4)) % 4);

/** File type from the `S_IFMT` bits of a stored mode. */
export const CPIO_FILE_TYPES = [
  "file",
  "directory",
  "symlink",
  "character-device",
  "block-device",
  "fifo",
  "socket",
  "unknown",
] as const;
export type CpioFileType = (typeof CPIO_FILE_TYPES)[number];

const FILE_TYPE_BITS: ReadonlyMap<number, CpioFileType> = new Map([
  [0o100000, "file"],
  [0o040000, "directory"],
  [0o120000, "symlink"],
  [0o020000, "character-device"],
  [0o060000, "block-device"],
  [0o010000, "fifo"],
  [0o140000, "socket"],
]);

export const cpioFileType = (mode: number): CpioFileType =>
  FILE_TYPE_BITS.get(mode & 0o170000) ?? "unknown";
