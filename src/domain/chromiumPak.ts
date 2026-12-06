import type {
  ChromiumPakEntryMetadata,
  ChromiumPakMetadata,
} from "./formatMetadata/chromiumPakMetadata.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "./parseFailure.js";

export type { ChromiumPakMetadata };

/**
 * Chromium resource pack (grit data pack, `.pak`). Version 5 starts with a
 * u32 version, a u8 text encoding, three padding bytes, a u16 resource count
 * and a u16 alias count. Version 4 has a u32 version, a u32 resource count and
 * a u8 encoding. The resource table follows: one `{u16 id, u32 offset}` entry
 * per resource plus an end entry whose offset ends the last resource. Version
 * 5 then has one `{u16 id, u16 resource index}` entry per alias. Resource
 * bytes follow the tables. All values are little-endian (Chromium
 * `ui/base/resource/data_pack.cc` and `tools/grit/grit/format/data_pack.py`).
 * Nothing is decompressed, decoded or executed.
 */
export const CHROMIUM_PAK_FORMAT = "chromium-pak";

const V4 = 4;
const V5 = 5;
const V4_HEADER_BYTES = 9;
const V5_HEADER_BYTES = 12;
const RESOURCE_ENTRY_BYTES = 6;
const ALIAS_ENTRY_BYTES = 4;
/**
 * Resource IDs are 16-bit, so a pack lists at most 65,536 distinct resources.
 * A version 4 count above that repeats IDs and is not read, which also bounds
 * the table read.
 */
const MAX_RESOURCE_COUNT = 0x1_0000;

const ENCODINGS: readonly ChromiumPakMetadata["encoding_name"][] = [
  "binary",
  "utf-8",
  "utf-16",
];

/** Chromium's brotli resources start with these bytes and a 6-byte size. */
const BROTLI_MAGIC = [0x1e, 0x9b] as const;
const BROTLI_HEADER_BYTES = 8;
const GZIP_MAGIC = [0x1f, 0x8b, 0x08] as const;
const GZIP_FIXED_HEADER_BYTES = 10;
const GZIP_FHCRC = 0x02;
const GZIP_FEXTRA = 0x04;
const GZIP_FNAME = 0x08;
const GZIP_FCOMMENT = 0x10;
const GZIP_OPTIONAL_FIELDS =
  GZIP_FHCRC | GZIP_FEXTRA | GZIP_FNAME | GZIP_FCOMMENT;
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;
/**
 * Leading resource bytes {@link chromiumPakCompression} reads, unless
 * {@link chromiumPakNeedsWholeResource} asks for the whole resource.
 */
export const CHROMIUM_PAK_RESOURCE_PROBE_BYTES = GZIP_FIXED_HEADER_BYTES;

const hex = (value: number): string => `0x${value.toString(16)}`;

export interface ChromiumPakHeader {
  readonly version: 4 | 5;
  readonly encoding: number;
  readonly resourceCount: number;
  readonly aliasCount: number;
  readonly headerBytes: number;
  /** Where the alias table, or for version 4 the resource table, ends. */
  readonly tablesEnd: number;
}

const u16 = (bytes: Uint8Array, at: number): number =>
  bytes[at]! | (bytes[at + 1]! << 8);
const u32 = (bytes: Uint8Array, at: number): number =>
  (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16)) +
  bytes[at + 3]! * 0x100_0000;

/** The header fields, or undefined when the prefix is not a version 4 or 5 header. */
const readHeader = (prefix: Uint8Array): ChromiumPakHeader | undefined => {
  if (prefix.length < 4) return undefined;
  const version = u32(prefix, 0);
  if (version === V5) {
    if (prefix.length < V5_HEADER_BYTES) return undefined;
    const resourceCount = u16(prefix, 8);
    const aliasCount = u16(prefix, 10);
    return {
      version,
      encoding: prefix[4]!,
      resourceCount,
      aliasCount,
      headerBytes: V5_HEADER_BYTES,
      tablesEnd:
        V5_HEADER_BYTES +
        (resourceCount + 1) * RESOURCE_ENTRY_BYTES +
        aliasCount * ALIAS_ENTRY_BYTES,
    };
  }
  if (version === V4) {
    if (prefix.length < V4_HEADER_BYTES) return undefined;
    const resourceCount = u32(prefix, 4);
    return {
      version,
      encoding: prefix[8]!,
      resourceCount,
      aliasCount: 0,
      headerBytes: V4_HEADER_BYTES,
      tablesEnd: V4_HEADER_BYTES + (resourceCount + 1) * RESOURCE_ENTRY_BYTES,
    };
  }
  return undefined;
};

export type ChromiumPakClaim =
  | { readonly state: "recognized" }
  | { readonly state: "refused"; readonly reason: string };

/**
 * Claim a pack by the layout Chromium's writer produces, since the format has
 * no magic beyond its version number: a known encoding, zero padding, a first
 * resource that starts exactly where the tables end, and resource offsets
 * that do not decrease or pass the end of the file as far as the prefix
 * shows. A pack whose tables end past the file is refused as truncated.
 */
export const chromiumPakRecognition = (
  prefix: Uint8Array,
  fileSize: number,
): ChromiumPakClaim | undefined => {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) return undefined;
  const header = readHeader(prefix);
  if (header === undefined || header.encoding >= ENCODINGS.length)
    return undefined;
  if (
    header.version === V5 &&
    (prefix[5] !== 0 || prefix[6] !== 0 || prefix[7] !== 0)
  )
    return undefined;
  const firstEntry = header.headerBytes;
  if (prefix.length < firstEntry + RESOURCE_ENTRY_BYTES) return undefined;
  if (u32(prefix, firstEntry + 2) !== header.tablesEnd) return undefined;
  const visible = Math.min(
    header.resourceCount + 1,
    Math.floor((prefix.length - firstEntry) / RESOURCE_ENTRY_BYTES),
  );
  // Tables cut off by the end of the file point past it; the order still holds.
  const truncated = header.tablesEnd > fileSize;
  let previous = header.tablesEnd;
  for (let index = 1; index < visible; index++) {
    const offset = u32(prefix, firstEntry + index * RESOURCE_ENTRY_BYTES + 2);
    if (offset < previous || (!truncated && offset > fileSize))
      return undefined;
    previous = offset;
  }
  if (truncated)
    return {
      state: "refused",
      reason: `Chromium resource pack tables end at offset ${hex(header.tablesEnd)}; the file ends at offset ${hex(fileSize)}`,
    };
  if (header.resourceCount > MAX_RESOURCE_COUNT)
    return {
      state: "refused",
      reason: `Chromium resource pack declares ${String(header.resourceCount)} resources; 16-bit resource IDs name at most ${String(MAX_RESOURCE_COUNT)}`,
    };
  return { state: "recognized" };
};

const requireHeader = (bytes: Uint8Array): ChromiumPakHeader => {
  const header = readHeader(bytes);
  if (header === undefined)
    throw malformedInput(
      CHROMIUM_PAK_FORMAT,
      "The file does not start with a version 4 or 5 Chromium resource pack header.",
      { offset: 0, field: "version" },
    );
  if (header.resourceCount > MAX_RESOURCE_COUNT)
    throw unsupportedInput(
      CHROMIUM_PAK_FORMAT,
      `The pack declares ${String(header.resourceCount)} resources; 16-bit resource IDs name at most ${String(MAX_RESOURCE_COUNT)}.`,
      { offset: 4, field: "resource_count" },
    );
  return header;
};

/**
 * Bytes to read from offset 0 to hold the header and every table, at most
 * about 640 KiB. A resource count the IDs cannot name is refused first.
 */
export const chromiumPakTablesBytes = (prefix: Uint8Array): number =>
  requireHeader(prefix).tablesEnd;

export interface ChromiumPakRegion {
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly resourceId: number;
  readonly resourceIndex: number;
  readonly aliasOf: number | null;
}

export interface ChromiumPakLayout {
  readonly metadata: ChromiumPakMetadata;
  readonly limitations: readonly string[];
  /** Resources in table order, then aliases in table order. */
  readonly entries: readonly ChromiumPakRegion[];
}

/**
 * Interpret the header and tables. `tables` holds the file's first
 * `chromiumPakTablesBytes` bytes. The checks are the ones Chromium's loader
 * applies: the tables fit in the file, no resource offset passes its end,
 * offsets do not decrease, and every alias names a listed resource. IDs that
 * a binary search cannot reach, and bytes after the last resource, are
 * reported as limitations.
 */
export const parseChromiumPak = (
  tables: Uint8Array,
  fileSize: number,
): ChromiumPakLayout => {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0)
    throw malformedInput(
      CHROMIUM_PAK_FORMAT,
      `The file size ${String(fileSize)} is not a non-negative integer.`,
      { offset: 0, field: "header" },
    );
  const header = requireHeader(tables);
  const encodingName = ENCODINGS[header.encoding];
  if (encodingName === undefined)
    throw malformedInput(
      CHROMIUM_PAK_FORMAT,
      `The text encoding ${String(header.encoding)} is not one Chromium accepts (0 binary, 1 UTF-8, 2 UTF-16).`,
      { offset: header.version === V5 ? 4 : 8, field: "encoding" },
    );
  if (header.tablesEnd > fileSize)
    throw truncatedInput(
      CHROMIUM_PAK_FORMAT,
      `The resource and alias tables end at offset ${hex(header.tablesEnd)}; the file ends at offset ${hex(fileSize)}.`,
      {
        offset: fileSize,
        field: "tables",
        extent: { availableBytes: fileSize, requiredBytes: header.tablesEnd },
      },
    );
  if (tables.length < header.tablesEnd)
    throw malformedInput(
      CHROMIUM_PAK_FORMAT,
      `The tables need ${String(header.tablesEnd)} leading bytes; ${String(tables.length)} were supplied.`,
      { offset: 0, field: "tables" },
    );

  const resourceAt = (index: number) => {
    const at = header.headerBytes + index * RESOURCE_ENTRY_BYTES;
    return { id: u16(tables, at), offset: u32(tables, at + 2), at };
  };
  const resources = Array.from(
    { length: header.resourceCount + 1 },
    (_, index) => resourceAt(index),
  );
  for (const [index, entry] of resources.entries())
    if (entry.offset > fileSize)
      throw malformedInput(
        CHROMIUM_PAK_FORMAT,
        `Resource table entry ${String(index)} points to offset ${hex(entry.offset)}, past the end of the file at ${hex(fileSize)}.`,
        { offset: entry.at + 2, field: "resource_offset" },
      );
  for (let index = 1; index < resources.length; index++)
    if (resources[index]!.offset < resources[index - 1]!.offset)
      throw malformedInput(
        CHROMIUM_PAK_FORMAT,
        `Resource table entry ${String(index)} starts at ${hex(resources[index]!.offset)}, before entry ${String(index - 1)} at ${hex(resources[index - 1]!.offset)}.`,
        { offset: resources[index]!.at + 2, field: "resource_offset" },
      );
  const aliasStart =
    header.headerBytes + (header.resourceCount + 1) * RESOURCE_ENTRY_BYTES;
  const aliases = Array.from({ length: header.aliasCount }, (_, index) => {
    const at = aliasStart + index * ALIAS_ENTRY_BYTES;
    return { id: u16(tables, at), resourceIndex: u16(tables, at + 2), at };
  });
  for (const [index, alias] of aliases.entries())
    if (alias.resourceIndex >= header.resourceCount)
      throw malformedInput(
        CHROMIUM_PAK_FORMAT,
        `Alias table entry ${String(index)} names resource index ${String(alias.resourceIndex)}; the pack lists ${String(header.resourceCount)} resources.`,
        { offset: alias.at + 2, field: "alias_resource_index" },
      );

  const listed = resources.slice(0, -1);
  const entries: ChromiumPakRegion[] = listed.map((entry, index) => ({
    path: String(entry.id),
    offset: entry.offset,
    length: resources[index + 1]!.offset - entry.offset,
    resourceId: entry.id,
    resourceIndex: index,
    aliasOf: null,
  }));
  for (const alias of aliases) {
    const target = entries[alias.resourceIndex]!;
    entries.push({
      path: String(alias.id),
      offset: target.offset,
      length: target.length,
      resourceId: alias.id,
      resourceIndex: alias.resourceIndex,
      aliasOf: target.resourceId,
    });
  }

  const limitations: string[] = [];
  const unordered = (ids: readonly number[]): number =>
    ids.filter((id, index) => index > 0 && id <= ids[index - 1]!).length;
  const disordered =
    unordered(listed.map((entry) => entry.id)) +
    unordered(aliases.map((alias) => alias.id));
  if (disordered > 0)
    limitations.push(
      `${String(disordered)} resource or alias ID(s) do not follow a strictly increasing order. Chromium finds IDs by binary search, so it may not reach those entries.`,
    );
  const seen = new Set<number>();
  const repeated = new Set<number>();
  for (const entry of entries)
    (seen.has(entry.resourceId) ? repeated : seen).add(entry.resourceId);
  if (repeated.size > 0)
    limitations.push(
      `${String(repeated.size)} ID(s) name more than one resource or alias, starting with ${String(Math.min(...repeated))}. Chromium serves only one entry per ID; the others share its member path, so extraction cannot write them together.`,
    );
  const firstOffset = resources[0]!.offset;
  if (firstOffset !== header.tablesEnd)
    limitations.push(
      firstOffset > header.tablesEnd
        ? `${String(firstOffset - header.tablesEnd)} byte(s) from offset ${hex(header.tablesEnd)}, where the tables end, to the first resource at ${hex(firstOffset)} are outside every resource.`
        : `The first resource starts at ${hex(firstOffset)}, inside the tables that end at ${hex(header.tablesEnd)}.`,
    );
  const dataEnd = resources.at(-1)!.offset;
  if (dataEnd < fileSize)
    limitations.push(
      `${String(fileSize - dataEnd)} byte(s) from offset ${hex(dataEnd)}, where the end entry says the last resource ends, to the end of the file are outside every resource.`,
    );

  return {
    metadata: {
      kind: "chromium-pak",
      version: header.version,
      encoding: header.encoding,
      encoding_name: encodingName,
      resource_count: header.resourceCount,
      alias_count: header.aliasCount,
      data_end: dataEnd,
    },
    limitations,
    entries,
  };
};

const startsWith = (bytes: Uint8Array, magic: readonly number[]): boolean =>
  bytes.length >= magic.length && magic.every((byte, at) => bytes[at] === byte);

/**
 * Whether the probe shows a gzip header with optional fields, whose end only
 * the whole resource can show. Chromium's writer sets none of them.
 */
export const chromiumPakNeedsWholeResource = (head: Uint8Array): boolean =>
  startsWith(head, GZIP_MAGIC) &&
  head.length > 3 &&
  (head[3]! & GZIP_OPTIONAL_FIELDS) !== 0;

/**
 * Whether the bytes hold a complete gzip header, as Chromium's
 * `net::GZipHeader::HasGZipHeader` decides: the magic, method 8, the fixed
 * fields, and every optional field its flags announce.
 */
const hasCompleteGzipHeader = (bytes: Uint8Array): boolean => {
  if (bytes.length < GZIP_FIXED_HEADER_BYTES || !startsWith(bytes, GZIP_MAGIC))
    return false;
  const flags = bytes[3]!;
  let at = GZIP_FIXED_HEADER_BYTES;
  if ((flags & GZIP_FEXTRA) !== 0) {
    if (at + 2 > bytes.length) return false;
    at += 2 + u16(bytes, at);
    if (at > bytes.length) return false;
  }
  for (const field of [GZIP_FNAME, GZIP_FCOMMENT])
    if ((flags & field) !== 0) {
      const end = bytes.indexOf(0, at);
      if (end < 0) return false;
      at = end + 1;
    }
  return (flags & GZIP_FHCRC) === 0 || at + 2 <= bytes.length;
};

/**
 * The codec Chromium's resource bundle would apply, from a resource's first
 * {@link CHROMIUM_PAK_RESOURCE_PROBE_BYTES} bytes (fewer for a short
 * resource), or the whole resource when {@link chromiumPakNeedsWholeResource}
 * says so. Codecs are checked in Chromium's order: gzip, brotli, zstd. The
 * brotli header declares the uncompressed size in its six bytes after the
 * magic.
 */
export const chromiumPakCompression = (
  head: Uint8Array,
): Pick<
  ChromiumPakEntryMetadata,
  "compression" | "declared_uncompressed_bytes"
> => {
  if (hasCompleteGzipHeader(head))
    return { compression: "gzip", declared_uncompressed_bytes: null };
  if (head.length >= BROTLI_HEADER_BYTES && startsWith(head, BROTLI_MAGIC)) {
    let size = 0;
    for (let at = BROTLI_HEADER_BYTES - 1; at >= BROTLI_MAGIC.length; at--)
      size = size * 0x100 + head[at]!;
    return { compression: "brotli", declared_uncompressed_bytes: size };
  }
  if (startsWith(head, ZSTD_MAGIC))
    return { compression: "zstd", declared_uncompressed_bytes: null };
  return { compression: null, declared_uncompressed_bytes: null };
};
