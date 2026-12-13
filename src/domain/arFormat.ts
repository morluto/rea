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

/** Name of the optional Arm64EC symbol index in COFF import libraries. */
const COFF_EC_INDEX = "/<ECSYMBOLS>/";

/**
 * Only the fixed header's trailing ASCII spaces are padding. The archive
 * reader decides whether a header sits where COFF places the EC index.
 */
export const readArHeader = (
  bytes: Uint8Array,
  archiveKind: "regular" | "thin" = "regular",
  allowCoffEcIndex = false,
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
  else if (
    AR_SYMBOL_NAMES.has(rawName) ||
    (allowCoffEcIndex && rawName === COFF_EC_INDEX)
  )
    name = { kind: "symbol-table", value: rawName };
  // Elsewhere llvm-ar lists the EC index as an ordinary member under this name.
  else if (rawName === COFF_EC_INDEX) name = { kind: "short", value: rawName };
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

const GNU_NAME_TERMINATOR = Buffer.from("/\n", "ascii");
const COFF_NAME_TERMINATOR = Buffer.of(0);

/**
 * Each admitted table owns its parsed entries, including malformed ones.
 * GNU entries end with "/\n". The Microsoft PE/COFF archive format stores
 * NUL-terminated names instead, so a table whose final name ends with NUL uses
 * that convention for every entry. llvm-lib and lld-link pad an odd-length
 * table with one newline inside its declared size, after that final NUL.
 */
export class ArNameTable {
  readonly #entries = new Map<number, ArNameLookup>();
  readonly #terminator: Buffer;

  constructor(private readonly table: Buffer) {
    const final = table.at(-1) === 0x0a ? table.at(-2) : table.at(-1);
    this.#terminator = final === 0 ? COFF_NAME_TERMINATOR : GNU_NAME_TERMINATOR;
  }

  resolve(
    offset: number,
    maximum: number,
  ): Result<
    Buffer,
    | { readonly kind: "reference" }
    | { readonly kind: "limit"; readonly required: number }
  > {
    const terminatorStart = offset - this.#terminator.length;
    if (
      offset >= this.table.length ||
      (offset !== 0 &&
        (terminatorStart < 0 ||
          !this.table
            .subarray(terminatorStart, offset)
            .equals(this.#terminator)))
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
    const end = this.table.indexOf(this.#terminator, offset);
    return end > offset
      ? ok(this.table.subarray(offset, end))
      : err({ kind: "reference" });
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
