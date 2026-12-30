import { z } from "zod";
import { err, ok, type Result } from "./result.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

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
  | {
      readonly kind: "coff-index";
      readonly value: typeof COFF_EC_INDEX | typeof COFF_XFG_INDEX;
    }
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

export const AR_BSD_SYMBOL_NAMES: ReadonlySet<string> = new Set([
  "__.SYMDEF",
  "__.SYMDEF SORTED",
  "__.SYMDEF_64",
  "__.SYMDEF_64 SORTED",
]);

export const AR_SYMBOL_NAMES: ReadonlySet<string> = new Set([
  "/",
  "/SYM64/",
  ...AR_BSD_SYMBOL_NAMES,
]);

export const COFF_EC_INDEX = "/<ECSYMBOLS>/";
const COFF_XFG_INDEX = "/<XFGHASHMAP>/";

const readArName = (
  rawName: string,
  archiveKind: "regular" | "thin",
  allowCoffIndex: boolean,
): Result<ArName, "name"> => {
  let name: ArName;
  if (rawName === "//") name = { kind: "gnu-table" };
  else if (AR_SYMBOL_NAMES.has(rawName))
    name = { kind: "symbol-table", value: rawName };
  else if (rawName === COFF_EC_INDEX || rawName === COFF_XFG_INDEX)
    name =
      archiveKind === "regular" && allowCoffIndex
        ? { kind: "coff-index", value: rawName }
        : { kind: "short", value: rawName };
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
  return ok(name);
};

export const readArHeader = (
  bytes: Uint8Array,
  archiveKind: "regular" | "thin" = "regular",
  allowCoffIndex = false,
): Result<ArHeader, "header" | "size" | "name"> => {
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    header.length !== AR_HEADER_BYTES ||
    header[58] !== 0x60 ||
    header[59] !== 0x0a
  )
    return err("header");
  const field = (start: number, end: number): string =>
    header.toString("latin1", start, end).replace(/^ +| +$/gu, "");
  const size = numberField(field(48, 58), 10);
  if (size === null) return err("size");
  const rawName = header.toString("latin1", 0, 16).replace(/ +$/u, "");
  const name = readArName(rawName, archiveKind, allowCoffIndex);
  if (!name.ok) return name;
  return ok({
    name: name.value,
    size,
    mtime: numberField(field(16, 28), 10, true),
    uid: numberField(field(28, 34), 10),
    gid: numberField(field(34, 40), 10),
    mode: numberField(field(40, 48), 8),
  });
};

export const arInlineName = (bytes: Buffer): Buffer | null => {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  const name = bytes.subarray(0, end);
  return name.includes(0) ? null : name;
};

const FIRST_MEMBER_DATA_OFFSET = AR_MAGIC.length + AR_HEADER_BYTES;

const isDebianMarker = (
  prefix: Uint8Array,
  { name, size }: ArHeader,
): boolean => {
  if (name.kind === "short") return name.value === "debian-binary";
  if (
    name.kind !== "bsd-inline" ||
    name.length > size ||
    name.length > prefix.length - FIRST_MEMBER_DATA_OFFSET
  )
    return false;
  const value = arInlineName(
    Buffer.from(
      prefix.buffer,
      prefix.byteOffset + FIRST_MEMBER_DATA_OFFSET,
      name.length,
    ),
  );
  return value !== null && value.equals(Buffer.from("debian-binary"));
};

export const recognizeArPrefix = (
  prefix: Uint8Array,
):
  | { readonly format: "ar" | "deb"; readonly hasMemberHeader: boolean }
  | undefined => {
  const kind = arArchiveKind(prefix);
  if (kind === undefined) return undefined;
  const parsed = readArHeader(
    prefix.subarray(AR_MAGIC.length, FIRST_MEMBER_DATA_OFFSET),
    kind,
  );
  return {
    format:
      kind === "regular" && parsed.ok && isDebianMarker(prefix, parsed.value)
        ? "deb"
        : "ar",
    hasMemberHeader: parsed.ok,
  };
};

export type ArMemberName = Result<
  string,
  "missing-table" | "reference" | "encoding"
>;

export interface ArMember {
  readonly header: ArHeader;
  readonly name: ArMemberName;
  readonly dataOffset: number;
  readonly dataSize: number;
}

export interface ArReadRange {
  readonly offset: number;
  readonly availableBytes: number;
  readonly requiredBytes: number;
}

export const arReadRange = (
  fileSize: number,
  offset: number,
  requiredBytes: number,
): ArReadRange => ({
  offset,
  availableBytes: fileSize - offset,
  requiredBytes,
});

export type ArMemberFailure =
  | {
      readonly kind: "truncated-header" | "inline-name-bounds";
      readonly range: ArReadRange;
    }
  | { readonly kind: "header"; readonly reason: "header" | "size" | "name" }
  | {
      readonly kind: "inline-name";
      readonly reason: "thin" | "length";
    }
  | { readonly kind: "name-limit"; readonly required: number };

const decodedArName = (bytes: Buffer | null): ArMemberName => {
  const text = bytes === null ? null : decodeUtf8PreservingBomOrNull(bytes);
  return text === null || text.length === 0 || text.includes("\0")
    ? err("encoding")
    : ok(text);
};

export const readArMember = async (
  read: (offset: number, length: number) => Buffer | Promise<Buffer>,
  fileSize: number,
  offset: number,
  options: {
    readonly archiveKind: "regular" | "thin";
    readonly allowCoffIndex?: boolean;
    readonly nameTable: ArNameTable | undefined;
    readonly maxNameBytes: number;
  },
): Promise<Result<ArMember, ArMemberFailure>> => {
  if (offset + AR_HEADER_BYTES > fileSize)
    return err({
      kind: "truncated-header",
      range: arReadRange(fileSize, offset, AR_HEADER_BYTES),
    });
  const parsed = readArHeader(
    await read(offset, AR_HEADER_BYTES),
    options.archiveKind,
    options.allowCoffIndex,
  );
  if (!parsed.ok) return err({ kind: "header", reason: parsed.error });
  const header = parsed.value;
  const dataOffset = offset + AR_HEADER_BYTES;
  const member = (name: ArMemberName, nameBytes = 0) =>
    ok({
      header,
      name,
      dataOffset: dataOffset + nameBytes,
      dataSize: header.size - nameBytes,
    });
  const { name } = header;
  if (name.kind === "bsd-inline") {
    const reason =
      options.archiveKind === "thin"
        ? "thin"
        : name.length > header.size
          ? "length"
          : undefined;
    if (reason !== undefined) return err({ kind: "inline-name", reason });
    const available = fileSize - dataOffset;
    if (name.length > options.maxNameBytes || name.length > available)
      return err({
        kind: "inline-name-bounds",
        range: arReadRange(fileSize, dataOffset, name.length),
      });
    const raw = arInlineName(await read(dataOffset, name.length));
    return member(decodedArName(raw), name.length);
  }
  if (name.kind === "gnu-reference") {
    if (options.nameTable === undefined) return member(err("missing-table"));
    const resolved = options.nameTable.resolve(
      name.offset,
      options.maxNameBytes,
    );
    if (resolved.ok) return member(decodedArName(resolved.value));
    return resolved.error.kind === "limit"
      ? err({ kind: "name-limit", required: resolved.error.required })
      : member(err("reference"));
  }
  return member(
    name.kind === "gnu-table"
      ? ok("//")
      : decodedArName(Buffer.from(name.value, "latin1")),
  );
};

type ArNameLookup = Result<Buffer, { readonly kind: "reference" }>;

const GNU_NAME_TERMINATOR = Buffer.from("/\n", "ascii");
const COFF_NAME_TERMINATOR = Buffer.of(0);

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
  coff_xfg_hash_map: z
    .strictObject({
      header_offset: z.int().nonnegative(),
      member_bytes: z.int().nonnegative(),
    })
    .exactOptional(),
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
