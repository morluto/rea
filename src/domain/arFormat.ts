import { z } from "zod";
import { err, ok, type Result } from "./result.js";

export const AR_MAGIC = Buffer.from("!<arch>\n", "ascii");
const THIN_MAGIC = Buffer.from("!<thin>\n", "ascii");
export const AR_HEADER_BYTES = 60;

export const arArchiveKind = (
  prefix: Uint8Array,
): "regular" | "thin" | undefined => {
  if (prefix.length < AR_MAGIC.length) return undefined;
  if (AR_MAGIC.every((byte, index) => prefix[index] === byte)) return "regular";
  if (THIN_MAGIC.every((byte, index) => prefix[index] === byte)) return "thin";
  return undefined;
};

const numberField = (text: string, radix: 8 | 10): number | null => {
  const pattern = radix === 8 ? /^[0-7]+$/u : /^\d+$/u;
  const value = pattern.test(text) ? Number.parseInt(text, radix) : NaN;
  return Number.isSafeInteger(value) ? value : null;
};

export type ArName =
  | { readonly kind: "short"; readonly value: string }
  | { readonly kind: "gnu-table" }
  | { readonly kind: "gnu-reference"; readonly offset: number }
  | { readonly kind: "bsd-inline"; readonly length: number };

export interface ArHeader {
  readonly name: ArName;
  readonly size: number;
  readonly mtime: number | null;
  readonly uid: number | null;
  readonly gid: number | null;
  readonly mode: number | null;
}

export const AR_SYMBOL_NAMES: ReadonlySet<string> = new Set([
  "/",
  "/SYM64/",
  "__.SYMDEF",
  "__.SYMDEF SORTED",
  "__.SYMDEF_64",
  "__.SYMDEF_64 SORTED",
]);

/** Only the fixed header's trailing ASCII spaces are padding. */
export const readArHeader = (
  bytes: Uint8Array,
): Result<ArHeader, "header" | "size" | "name"> => {
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    header.length !== AR_HEADER_BYTES ||
    header[58] !== 0x60 ||
    header[59] !== 0x0a
  )
    return err("header");
  const field = (start: number, end: number): string =>
    header.toString("latin1", start, end).trim();
  const size = numberField(field(48, 58), 10);
  if (size === null) return err("size");
  const rawName = header.toString("latin1", 0, 16).replace(/ +$/u, "");
  let name: ArName;
  if (rawName === "//") name = { kind: "gnu-table" };
  else if (rawName.startsWith("#1/")) {
    const length = numberField(rawName.slice(3), 10);
    if (length === null) return err("name");
    name = { kind: "bsd-inline", length };
  } else if (rawName.startsWith("/") && !AR_SYMBOL_NAMES.has(rawName)) {
    const offset = numberField(rawName.slice(1), 10);
    if (offset === null) return err("name");
    name = { kind: "gnu-reference", offset };
  } else
    name = {
      kind: "short",
      value: AR_SYMBOL_NAMES.has(rawName)
        ? rawName
        : rawName.replace(/\/$/u, ""),
    };
  return ok({
    name,
    size,
    mtime: numberField(field(16, 28), 10),
    uid: numberField(field(28, 34), 10),
    gid: numberField(field(34, 40), 10),
    mode: numberField(field(40, 48), 8),
  });
};

/** BSD inline names may have trailing NUL padding, but not interior NULs. */
export const arInlineName = (bytes: Buffer): Buffer | null => {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  const name = bytes.subarray(0, end);
  return name.includes(0) ? null : name;
};

/** Resolve a complete GNU table entry without scanning beyond the caller's budget. */
export const arGnuName = (
  table: Buffer,
  offset: number,
  maximum: number,
): Result<Buffer, "reference" | "limit"> => {
  if (offset >= table.length || (offset > 0 && table[offset - 1] !== 0x0a))
    return err("reference");
  const window = table.subarray(offset, offset + maximum + 2);
  const end = window.indexOf(0x0a);
  if (end === -1)
    return err(window.length === maximum + 2 ? "limit" : "reference");
  if (end < 1 || window[end - 1] !== 0x2f) return err("reference");
  if (end - 1 > maximum) return err("limit");
  return ok(window.subarray(0, end - 1));
};

export const arMetadataSchema = z.strictObject({
  kind: z.literal("ar"),
  archive_kind: z.enum(["regular", "thin"]),
  symbol_tables: z.int().nonnegative(),
});

export const arEntryMetadataSchema = z.strictObject({
  kind: z.literal("ar-entry"),
  source_path: z.string(),
  header_offset: z.int().nonnegative(),
  member_bytes: z.int().nonnegative(),
  mode: z.int().nonnegative().nullable(),
  uid: z.int().nonnegative().nullable(),
  gid: z.int().nonnegative().nullable(),
  mtime: z.int().nonnegative().nullable(),
  external: z.boolean(),
});

export type ArMetadata = z.infer<typeof arMetadataSchema>;
