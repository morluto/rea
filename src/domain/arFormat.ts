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

const numberField = (
  text: string,
  radix: 8 | 10,
  signed = false,
): number | null => {
  const pattern = radix === 8 ? /^[0-7]+$/u : signed ? /^-?\d+$/u : /^\d+$/u;
  const value = pattern.test(text) ? Number.parseInt(text, radix) : NaN;
  return Number.isSafeInteger(value) ? value : null;
};

export type ArName =
  | { readonly kind: "short"; readonly value: string }
  | { readonly kind: "symbol-table"; readonly value: string }
  | { readonly kind: "gnu-table" }
  | {
      readonly kind: "gnu-reference";
      readonly offset: number;
      readonly nestedOffset?: number;
    }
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
  archiveKind: "regular" | "thin" = "regular",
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
  else if (AR_SYMBOL_NAMES.has(rawName))
    name = { kind: "symbol-table", value: rawName };
  else if (rawName.startsWith("#1/")) {
    const length = numberField(rawName.slice(3), 10);
    if (length === null) return err("name");
    name = { kind: "bsd-inline", length };
  } else if (rawName.startsWith("/")) {
    const parts = rawName.slice(1).split(":");
    if (parts.length > 2 || (parts.length === 2 && archiveKind !== "thin"))
      return err("name");
    const offset = numberField(parts[0] ?? "", 10);
    if (offset === null) return err("name");
    const nestedOffset =
      parts.length === 2 ? numberField(parts[1] ?? "", 10) : undefined;
    if (nestedOffset === null) return err("name");
    name = {
      kind: "gnu-reference",
      offset,
      ...(nestedOffset === undefined ? {} : { nestedOffset }),
    };
  } else
    name = {
      kind: "short",
      value: rawName.replace(/\/$/u, ""),
    };
  return ok({
    name,
    size,
    mtime: numberField(field(16, 28), 10, true),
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

type ArNameLookup = Result<Buffer, { readonly kind: "reference" }>;

/**
 * Each admitted table owns its parsed entries, including malformed ones.
 * GNU entries end with "/\n". The Microsoft PE/COFF archive format stores
 * NUL-terminated names instead, so a table whose final byte is NUL uses that
 * convention for every entry.
 */
export class ArNameTable {
  readonly #entries = new Map<number, ArNameLookup>();
  readonly #separator: number;

  constructor(private readonly table: Buffer) {
    // An MS/COFF table is NUL-terminated at its last entry, but LLVM pads an
    // odd-length table with one extra newline inside the member's declared
    // size (computeStringTable in ArchiveWriter.cpp), so the final byte is
    // 0x0a with the NUL beneath it. GNU tables end "/\n" (or "/\n\n" for the
    // MinGW form), where the byte under the last newline is never NUL, so
    // treating "newline over a NUL" as the pad keeps GNU detection intact.
    this.#separator = this.#lastByteAfterPad() === 0 ? 0x00 : 0x0a;
  }

  resolve(
    offset: number,
    maximum: number,
  ): Result<
    Buffer,
    | { readonly kind: "reference" }
    | { readonly kind: "limit"; readonly required: number }
  > {
    if (
      offset >= this.table.length ||
      (offset > 0 && this.table[offset - 1] !== this.#separator)
    )
      return err({ kind: "reference" });
    let entry = this.#entries.get(offset);
    if (entry === undefined) {
      entry = this.#entry(offset);
      this.#entries.set(offset, entry);
    }
    if (!entry.ok) return entry;
    if (entry.value.length > maximum)
      return err({ kind: "limit", required: entry.value.length });
    return entry;
  }

  #entry(offset: number): ArNameLookup {
    const end = this.table.indexOf(this.#separator, offset);
    if (this.#separator === 0x00)
      return end > offset
        ? ok(this.table.subarray(offset, end))
        : err({ kind: "reference" });
    return end <= offset || this.table[end - 1] !== 0x2f
      ? err({ kind: "reference" })
      : ok(this.table.subarray(offset, end - 1));
  }

  /** The last byte that is not a newline pad LLVM adds to an odd-length table. */
  #lastByteAfterPad(): number | undefined {
    let index = this.table.length;
    while (index > 0 && this.table[index - 1] === 0x0a) index -= 1;
    return index > 0 ? this.table[index - 1] : undefined;
  }
}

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
  mtime: z.int().nullable(),
  external: z.boolean(),
  nested_member_offset: z.int().nonnegative().exactOptional(),
});

export type ArMetadata = z.infer<typeof arMetadataSchema>;
