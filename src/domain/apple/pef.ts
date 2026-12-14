import { BinaryReader } from "../binaryContainer.js";
import { decodeLimit, truncatedInput } from "../parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import { byteToHex } from "../../kernel/byteToHex.js";

const FORMAT = "apple-pef";

/** Leading 8-byte ASCII signature (`Joy!peff`) of a Classic Mac OS PEF container. */
export const PEF_PREFIX_BYTES = 8;
export const PEF_CONTAINER_HEADER_BYTES = 40;
export const PEF_SECTION_HEADER_BYTES = 28;
export const PEF_LOADER_HEADER_BYTES = 56;
export const PEF_IMPORTED_LIBRARY_BYTES = 24;
export const PEF_IMPORTED_SYMBOL_BYTES = 4;
export const PEF_EXPORTED_KEY_BYTES = 4;
export const PEF_EXPORTED_SYMBOL_BYTES = 10;
const PEF_RELOC_HEADER_BYTES = 12;

/** Maximum section headers admitted for one PEF container. */
export const PEF_MAX_SECTIONS = 256;
/** Maximum loader section bytes read into memory for table decoding. */
export const PEF_MAX_LOADER_BYTES = 8 * 1024 * 1024;
/** Maximum imported library rows retained inline in container metadata. */
export const PEF_MAX_INLINE_IMPORTED_LIBRARIES = 256;
/** Maximum imported symbol rows retained inline in container metadata. */
export const PEF_MAX_INLINE_IMPORTED_SYMBOLS = 1024;
/** Maximum exported symbol rows retained inline in container metadata. */
export const PEF_MAX_INLINE_EXPORTED_SYMBOLS = 1024;
/** Maximum bytes decoded for one section, library, or symbol name. */
export const PEF_MAX_STRING_BYTES = 4096;

export const PEF_SECTION_COUNT_LIMIT = "pef_section_count";
export const PEF_LOADER_BYTES_LIMIT = "pef_loader_bytes";

/** Seconds between 1904-01-01T00:00:00Z (Mac HFS epoch) and 1970-01-01T00:00:00Z. */
const HFS_TO_UNIX_EPOCH_SECONDS = 2_082_844_800;

/** Maximum export hash table power decoded (2^20 slots = 4 MiB). */
const MAX_EXPORT_HASH_POWER = 20;

export const PEF_SECTION_KINDS = [
  "code",
  "unpacked-data",
  "pattern-initialized-data",
  "constant",
  "loader",
  "debug",
  "executable-data",
  "exception",
  "traceback",
  "unknown",
] as const;
export type PefSectionKind = (typeof PEF_SECTION_KINDS)[number];

export const PEF_SHARE_KINDS = [
  "process",
  "global",
  "protected",
  "unknown",
] as const;
export type PefShareKind = (typeof PEF_SHARE_KINDS)[number];

export const PEF_SYMBOL_CLASSES = [
  "code",
  "data",
  "tvector",
  "toc",
  "glue",
  "unknown",
] as const;
export type PefSymbolClass = (typeof PEF_SYMBOL_CLASSES)[number];

export const PEF_IMPORT_LIBRARY_OPTIONS = ["weak", "init-before"] as const;
export type PefImportLibraryOption =
  (typeof PEF_IMPORT_LIBRARY_OPTIONS)[number];

const SECTION_KIND_BY_CODE: Readonly<Record<number, PefSectionKind>> = {
  0: "code",
  1: "unpacked-data",
  2: "pattern-initialized-data",
  3: "constant",
  4: "loader",
  5: "debug",
  6: "executable-data",
  7: "exception",
  8: "traceback",
};

const SHARE_KIND_BY_CODE: Readonly<Record<number, PefShareKind>> = {
  1: "process",
  4: "global",
  5: "protected",
};

const SYMBOL_CLASS_BY_CODE: Readonly<Record<number, PefSymbolClass>> = {
  0: "code",
  1: "data",
  2: "tvector",
  3: "toc",
  4: "glue",
};

const STANDARD_ARCHITECTURES = new Set(["pwpc", "m68k"]);

export interface PefSectionFacts {
  readonly index: number;
  readonly name: string | null;
  readonly name_offset: number;
  readonly default_address: number;
  readonly total_size: number;
  readonly unpacked_size: number;
  readonly packed_size: number;
  readonly container_offset: number;
  readonly section_kind: PefSectionKind;
  readonly section_kind_code: number;
  readonly share_kind: PefShareKind;
  readonly share_kind_code: number;
  readonly alignment_power: number;
  readonly alignment_bytes: number | null;
  readonly reserved_a: number;
  readonly in_bounds: boolean;
}

export interface PefImportedLibraryFacts {
  readonly name: string | null;
  readonly name_offset: number;
  readonly old_imp_version: number;
  readonly current_version: number;
  readonly imported_symbol_count: number;
  readonly first_imported_symbol: number;
  readonly options: number;
  readonly option_names: readonly PefImportLibraryOption[];
  readonly unknown_options: number;
}

export interface PefImportedSymbolFacts {
  readonly name: string | null;
  readonly name_offset: number;
  readonly symbol_class: PefSymbolClass;
  readonly symbol_class_code: number;
  readonly weak: boolean;
}

export interface PefExportedSymbolFacts {
  readonly name: string | null;
  readonly name_offset: number;
  readonly name_length: number;
  readonly symbol_class: PefSymbolClass;
  readonly symbol_class_code: number;
  readonly symbol_value: number;
  readonly section_index: number;
}

export interface PefLoaderFacts {
  readonly section_index: number;
  readonly main_section: number;
  readonly main_offset: number;
  readonly init_section: number;
  readonly init_offset: number;
  readonly term_section: number;
  readonly term_offset: number;
  readonly imported_library_count: number;
  readonly total_imported_symbol_count: number;
  readonly reloc_section_count: number;
  readonly reloc_instr_offset: number;
  readonly loader_strings_offset: number;
  readonly export_hash_offset: number;
  readonly export_hash_table_power: number;
  readonly exported_symbol_count: number;
  readonly imported_libraries: readonly PefImportedLibraryFacts[];
  readonly omitted_imported_libraries: number;
  readonly imported_symbols: readonly PefImportedSymbolFacts[];
  readonly omitted_imported_symbols: number;
  readonly exported_symbols: readonly PefExportedSymbolFacts[];
  readonly omitted_exported_symbols: number;
}

export interface ApplePefFacts {
  readonly kind: "apple-pef";
  readonly tag1: "Joy!";
  readonly tag2: "peff";
  readonly architecture: string | null;
  readonly architecture_hex: string | null;
  readonly format_version: number;
  readonly date_time_stamp: number;
  readonly date_time_stamp_iso: string | null;
  readonly old_def_version: number;
  readonly old_imp_version: number;
  readonly current_version: number;
  readonly section_count: number;
  readonly inst_section_count: number;
  readonly reserved_a: number;
  readonly sections: readonly PefSectionFacts[];
  readonly loader: PefLoaderFacts | null;
}

export interface PefEntryFact {
  readonly role: "header" | "section";
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly executable: boolean;
  readonly in_bounds: boolean;
  readonly section_index: number | null;
  readonly section_kind: PefSectionKind | null;
  readonly default_address: number | null;
  readonly total_size: number | null;
  readonly unpacked_size: number | null;
  readonly packed_size: number | null;
  readonly alignment_power: number | null;
  readonly limitations: readonly string[];
}

export type PefInspection =
  | { readonly kind: "unrecognized"; readonly detail: string }
  | {
      readonly kind: "apple-pef";
      readonly facts: ApplePefFacts;
      readonly entries: readonly PefEntryFact[];
      readonly limitations: readonly string[];
    };

/** Random-access byte source. A short read is treated as truncation. */
export interface PefByteSource {
  readonly length: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

const MAGIC_BYTES = [0x4a, 0x6f, 0x79, 0x21, 0x70, 0x65, 0x66, 0x66] as const;

/** True when `prefix` starts with the 8-byte ASCII signature `Joy!peff`. */
export const hasApplePefMagic = (prefix: Uint8Array): boolean => {
  if (prefix.length < PEF_PREFIX_BYTES) return false;
  for (let index = 0; index < MAGIC_BYTES.length; index += 1)
    if (prefix[index] !== MAGIC_BYTES[index]) return false;
  return true;
};

class Notes {
  readonly items: string[] = [];
  readonly #seen = new Set<string>();

  add(message: string): void {
    if (this.#seen.has(message)) return;
    this.#seen.add(message);
    this.items.push(message);
  }
}

const readExact = async (
  source: PefByteSource,
  offset: number,
  length: number,
  field?: string,
): Promise<Buffer> => {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > source.length
  )
    throw truncatedInput(
      FORMAT,
      `PEF structure at offset ${offset} requires ${length} bytes past the ${source.length}-byte file.`,
      {
        offset,
        ...(field === undefined ? {} : { field }),
        extent: {
          availableBytes: Math.max(0, source.length - Math.max(0, offset)),
          requiredBytes: Math.max(0, length),
        },
      },
    );
  if (length === 0) return Buffer.alloc(0);
  const chunk = await source.read(offset, length);
  if (chunk.length !== length)
    throw truncatedInput(
      FORMAT,
      `PEF read at offset ${offset} returned ${chunk.length} of ${length} bytes.`,
      {
        offset,
        ...(field === undefined ? {} : { field }),
        extent: { availableBytes: chunk.length, requiredBytes: length },
      },
    );
  return Buffer.from(chunk);
};

const bytesToHex = (bytes: Uint8Array): string => {
  let out = "";
  for (const byte of bytes) out += byteToHex(byte);
  return out;
};

const decodeFourCharCode = (bytes: Uint8Array): string | null => {
  if (bytes.length !== 4) return null;
  for (const byte of bytes) if (byte < 0x20 || byte > 0x7e) return null;
  return String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
};

const hfsTimestampToIso = (seconds: number): string | null => {
  if (seconds === 0) return null;
  return new Date((seconds - HFS_TO_UNIX_EPOCH_SECONDS) * 1000).toISOString();
};

const readNullTerminatedString = (
  buffer: Buffer,
  startOffset: number,
):
  | { readonly text: string | null; readonly byteLength: number }
  | undefined => {
  if (startOffset < 0 || startOffset >= buffer.length) return undefined;
  const maxEnd = Math.min(
    buffer.length,
    startOffset + PEF_MAX_STRING_BYTES + 1,
  );
  let end = startOffset;
  while (end < maxEnd && buffer[end] !== 0) end += 1;
  // The terminator must sit inside the bounded scan, so a name never runs
  // past PEF_MAX_STRING_BYTES.
  if (end >= maxEnd || buffer[end] !== 0) return undefined;
  const slice = buffer.subarray(startOffset, end);
  return {
    text: decodeUtf8PreservingBomOrNull(slice),
    byteLength: end - startOffset,
  };
};

const readSizedString = (
  buffer: Buffer,
  startOffset: number,
  length: number,
): string | null | undefined => {
  if (
    startOffset < 0 ||
    length < 0 ||
    length > PEF_MAX_STRING_BYTES ||
    startOffset + length > buffer.length
  )
    return undefined;
  return decodeUtf8PreservingBomOrNull(
    buffer.subarray(startOffset, startOffset + length),
  );
};

const sanitizeSectionName = (name: string): string =>
  name
    .replace(/[^A-Za-z0-9._-]+/gu, "_")
    .replace(/^[._-]+|[._-]+$/gu, "")
    .slice(0, 48);

const sectionEntryPath = (
  index: number,
  kind: PefSectionKind,
  name: string | null,
): string => {
  const sanitized = name === null ? "" : sanitizeSectionName(name);
  return sanitized.length > 0
    ? `sections/${index}-${kind}-${sanitized}.bin`
    : `sections/${index}-${kind}.bin`;
};

const decodeLibraryOptions = (
  options: number,
): {
  readonly names: readonly PefImportLibraryOption[];
  readonly unknown: number;
} => {
  const names: PefImportLibraryOption[] = [];
  if ((options & 0x40) !== 0) names.push("weak");
  if ((options & 0x80) !== 0) names.push("init-before");
  return { names, unknown: options & ~0xc0 };
};

/**
 * Validate per-kind section size invariants per Mac OS Runtime Architectures
 * (section headers). Conflicting sizes are noted as limitations while the raw
 * declared values stay intact in the output.
 */
const checkSectionSizes = (
  index: number,
  sectionKind: PefSectionKind,
  totalSize: number,
  unpackedSize: number,
  packedSize: number,
  notes: Notes,
): void => {
  switch (sectionKind) {
    case "code":
    case "unpacked-data":
    case "constant":
    case "executable-data":
      if (totalSize < unpackedSize)
        notes.add(
          `PEF section ${index} declares totalSize ${totalSize} below unpackedSize ${unpackedSize}.`,
        );
      if (packedSize !== unpackedSize)
        notes.add(
          `PEF section ${index} ${sectionKind} declares packedSize ${packedSize} that differs from unpackedSize ${unpackedSize}.`,
        );
      return;
    case "pattern-initialized-data":
      if (totalSize < unpackedSize)
        notes.add(
          `PEF section ${index} declares totalSize ${totalSize} below unpackedSize ${unpackedSize}.`,
        );
      return;
    // Non-instantiated sections ignore totalSize and unpackedSize.
    case "loader":
    case "debug":
    case "exception":
    case "traceback":
    case "unknown":
      return;
  }
};

/**
 * Validate a loader entry point section index against the container section
 * count. A value of -1 means "no entry point"; anything else outside
 * [0, containerSectionCount) is reported as a limitation.
 */
const checkLoaderEntryPointSection = (
  field: "main" | "init" | "term",
  sectionIndex: number,
  containerSectionCount: number,
  notes: Notes,
): void => {
  if (sectionIndex === -1) return;
  if (sectionIndex >= 0 && sectionIndex < containerSectionCount) return;
  notes.add(
    `PEF loader ${field} section index ${sectionIndex} is outside the ${containerSectionCount}-section container.`,
  );
};

/**
 * Validate an exported symbol's section index against the container section
 * count. -2 (absolute symbol) and -3 (re-export) are allowed special values;
 * other negatives are unknown, and non-negative indices must be in range.
 */
const checkExportedSymbolSection = (
  symbolIndex: number,
  sectionIndex: number,
  containerSectionCount: number,
  notes: Notes,
): void => {
  if (sectionIndex >= 0) {
    if (sectionIndex < containerSectionCount) return;
    notes.add(
      `PEF exported symbol ${symbolIndex} section index ${sectionIndex} is outside the ${containerSectionCount}-section container.`,
    );
    return;
  }
  if (sectionIndex === -2 || sectionIndex === -3) return;
  notes.add(
    `PEF exported symbol ${symbolIndex} has unknown special section index ${sectionIndex}.`,
  );
};

const parseLoaderSection = (
  sectionIndex: number,
  containerSectionCount: number,
  loaderBytes: Buffer,
  notes: Notes,
): PefLoaderFacts | null => {
  if (loaderBytes.length < PEF_LOADER_HEADER_BYTES) {
    notes.add(
      "PEF loader section is truncated before the 56-byte loader header.",
    );
    return null;
  }

  const loaderReader = new BinaryReader(loaderBytes, false, FORMAT);
  const mainSection = loaderReader.i32(0);
  const mainOffset = loaderReader.u32(4);
  const initSection = loaderReader.i32(8);
  const initOffset = loaderReader.u32(12);
  const termSection = loaderReader.i32(16);
  const termOffset = loaderReader.u32(20);
  const importedLibraryCount = loaderReader.u32(24);
  const totalImportedSymbolCount = loaderReader.u32(28);
  const relocSectionCount = loaderReader.u32(32);
  const relocInstrOffset = loaderReader.u32(36);
  const loaderStringsOffset = loaderReader.u32(40);
  const exportHashOffset = loaderReader.u32(44);
  const exportHashTablePower = loaderReader.u32(48);
  const exportedSymbolCount = loaderReader.u32(52);

  checkLoaderEntryPointSection(
    "main",
    mainSection,
    containerSectionCount,
    notes,
  );
  checkLoaderEntryPointSection(
    "init",
    initSection,
    containerSectionCount,
    notes,
  );
  checkLoaderEntryPointSection(
    "term",
    termSection,
    containerSectionCount,
    notes,
  );

  const hasNames =
    importedLibraryCount > 0 ||
    totalImportedSymbolCount > 0 ||
    exportedSymbolCount > 0;
  const stringTableValid =
    loaderStringsOffset >= PEF_LOADER_HEADER_BYTES &&
    loaderStringsOffset <= loaderBytes.length;
  // Standard layout: imported libraries, imported symbols, relocation headers,
  // relocation instructions, strings, then the export hash, key and symbol tables.
  // The string table ends at the next table start so names cannot run into it.
  const importedTablesEnd =
    PEF_LOADER_HEADER_BYTES +
    importedLibraryCount * PEF_IMPORTED_LIBRARY_BYTES +
    totalImportedSymbolCount * PEF_IMPORTED_SYMBOL_BYTES +
    relocSectionCount * PEF_RELOC_HEADER_BYTES;
  const exportHashPowerSupported =
    exportHashTablePower <= MAX_EXPORT_HASH_POWER;
  const exportKeyOffset = exportHashPowerSupported
    ? exportHashOffset + (1 << exportHashTablePower) * 4
    : exportHashOffset;
  const exportSymbolOffset =
    exportKeyOffset + exportedSymbolCount * PEF_EXPORTED_KEY_BYTES;
  const stringRange: {
    end: number;
    overlap?: { name: string; start: number; end: number };
  } = { end: loaderBytes.length };
  const excludeTable = (start: number, end: number, name: string): void => {
    if (end <= start) return;
    if (start <= loaderStringsOffset && loaderStringsOffset < end) {
      stringRange.overlap ??= { name, start, end };
      stringRange.end = loaderStringsOffset;
    } else if (start >= loaderStringsOffset && start < stringRange.end) {
      stringRange.end = start;
    }
  };
  excludeTable(
    0,
    importedTablesEnd,
    "imported library, imported symbol and relocation header tables",
  );
  excludeTable(exportHashOffset, exportKeyOffset, "export hash table");
  excludeTable(exportKeyOffset, exportSymbolOffset, "export key table");
  excludeTable(
    exportSymbolOffset,
    exportSymbolOffset + exportedSymbolCount * PEF_EXPORTED_SYMBOL_BYTES,
    "export symbol table",
  );
  const relocationHeadersOffset =
    PEF_LOADER_HEADER_BYTES +
    importedLibraryCount * PEF_IMPORTED_LIBRARY_BYTES +
    totalImportedSymbolCount * PEF_IMPORTED_SYMBOL_BYTES;
  const availableRelocationHeaders = Math.min(
    relocSectionCount,
    Math.floor(
      Math.max(0, loaderBytes.length - relocationHeadersOffset) /
        PEF_RELOC_HEADER_BYTES,
    ),
  );
  if (availableRelocationHeaders < relocSectionCount)
    notes.add("PEF relocation header table is truncated.");
  for (let index = 0; index < availableRelocationHeaders; index++) {
    const header = relocationHeadersOffset + index * PEF_RELOC_HEADER_BYTES;
    // Counts are 16-bit blocks; offsets are bytes relative to the instruction area.
    const blocks = loaderReader.u32(header + 4);
    if (blocks === 0) continue;
    const start = relocInstrOffset + loaderReader.u32(header + 8);
    const end = start + blocks * 2;
    if (start > loaderBytes.length || end > loaderBytes.length)
      notes.add(
        "PEF relocation instruction range extends beyond the loader section.",
      );
    excludeTable(start, end, "relocation instruction");
  }
  const stringTableEnd = stringRange.end;
  const overlappingTable = stringRange.overlap;
  const stringTable = stringTableValid
    ? loaderBytes.subarray(loaderStringsOffset, stringTableEnd)
    : Buffer.alloc(0);
  if (!stringTableValid && hasNames)
    notes.add(
      `PEF loader string table offset ${loaderStringsOffset} is outside the ${loaderBytes.length}-byte loader section body.`,
    );
  if (stringTableValid && hasNames) {
    if (overlappingTable !== undefined)
      notes.add(
        `PEF loader string table offset ${loaderStringsOffset} overlaps the ${overlappingTable.name} range ${overlappingTable.start}..${overlappingTable.end}.`,
      );
    if (exportedSymbolCount > 0 && exportHashOffset < loaderStringsOffset)
      notes.add(
        `PEF loader export hash table offset ${exportHashOffset} precedes the string table offset ${loaderStringsOffset}; the loader table layout is non-standard and names are bounded by the next table start or the loader end.`,
      );
  }

  // Imported libraries start immediately after the 56-byte loader header.
  const availableLibraries = Math.min(
    importedLibraryCount,
    Math.floor(
      Math.max(0, loaderBytes.length - PEF_LOADER_HEADER_BYTES) /
        PEF_IMPORTED_LIBRARY_BYTES,
    ),
  );
  if (availableLibraries < importedLibraryCount)
    notes.add("PEF loader imported library table is truncated.");

  const librariesToRead = Math.min(
    availableLibraries,
    PEF_MAX_INLINE_IMPORTED_LIBRARIES,
  );
  const importedLibraries: PefImportedLibraryFacts[] = [];
  for (let index = 0; index < librariesToRead; index += 1) {
    const base = PEF_LOADER_HEADER_BYTES + index * PEF_IMPORTED_LIBRARY_BYTES;
    const nameOffset = loaderReader.u32(base);
    const oldImpVersion = loaderReader.u32(base + 4);
    const currentVersion = loaderReader.u32(base + 8);
    const libImportedSymbolCount = loaderReader.u32(base + 12);
    const firstImportedSymbol = loaderReader.u32(base + 16);
    const options = loaderReader.u8(base + 20);
    const decodedOptions = decodeLibraryOptions(options);
    if (decodedOptions.unknown !== 0)
      notes.add(
        `PEF imported library ${index} has unknown option bits 0x${byteToHex(decodedOptions.unknown)}.`,
      );
    // Compare without overflowing first_imported_symbol + imported_symbol_count.
    if (
      firstImportedSymbol > totalImportedSymbolCount ||
      libImportedSymbolCount > totalImportedSymbolCount - firstImportedSymbol
    )
      notes.add(
        `PEF imported library ${index} references imported symbols ${firstImportedSymbol}..${firstImportedSymbol + libImportedSymbolCount - 1} past the ${totalImportedSymbolCount}-entry imported symbol table.`,
      );
    const decodedName = readNullTerminatedString(stringTable, nameOffset);
    if (decodedName === undefined || decodedName.text === null)
      notes.add(
        `PEF imported library ${index} name at loader string offset ${nameOffset} could not be decoded.`,
      );
    importedLibraries.push({
      name: decodedName?.text ?? null,
      name_offset: nameOffset,
      old_imp_version: oldImpVersion,
      current_version: currentVersion,
      imported_symbol_count: libImportedSymbolCount,
      first_imported_symbol: firstImportedSymbol,
      options,
      option_names: decodedOptions.names,
      unknown_options: decodedOptions.unknown,
    });
  }
  const omittedImportedLibraries =
    importedLibraryCount - importedLibraries.length;
  if (
    availableLibraries === importedLibraryCount &&
    omittedImportedLibraries > 0
  )
    notes.add(
      `PEF loader lists ${importedLibraryCount} imported libraries; ${omittedImportedLibraries} omitted past the inline ceiling of ${PEF_MAX_INLINE_IMPORTED_LIBRARIES}.`,
    );

  // Imported symbols follow the full declared imported library table.
  const importedSymbolsOffset =
    PEF_LOADER_HEADER_BYTES + importedLibraryCount * PEF_IMPORTED_LIBRARY_BYTES;
  const availableImportedSymbols =
    importedSymbolsOffset <= loaderBytes.length
      ? Math.min(
          totalImportedSymbolCount,
          Math.floor(
            (loaderBytes.length - importedSymbolsOffset) /
              PEF_IMPORTED_SYMBOL_BYTES,
          ),
        )
      : 0;
  if (availableImportedSymbols < totalImportedSymbolCount)
    notes.add("PEF loader imported symbol table is truncated.");

  const importedSymbolsToRead = Math.min(
    availableImportedSymbols,
    PEF_MAX_INLINE_IMPORTED_SYMBOLS,
  );
  const importedSymbols: PefImportedSymbolFacts[] = [];
  for (let index = 0; index < importedSymbolsToRead; index += 1) {
    const word = loaderReader.u32(
      importedSymbolsOffset + index * PEF_IMPORTED_SYMBOL_BYTES,
    );
    const classByte = (word >>> 24) & 0xff;
    const weak = (classByte & 0x80) !== 0;
    const symbolClassCode = classByte & 0x7f;
    const symbolClass = SYMBOL_CLASS_BY_CODE[symbolClassCode] ?? "unknown";
    if (symbolClass === "unknown")
      notes.add(
        `PEF imported symbol ${index} has unknown symbol class ${symbolClassCode}.`,
      );
    const nameOffset = word & 0x00ff_ffff;
    const decodedName = readNullTerminatedString(stringTable, nameOffset);
    if (decodedName === undefined || decodedName.text === null)
      notes.add(
        `PEF imported symbol ${index} name at loader string offset ${nameOffset} could not be decoded.`,
      );
    importedSymbols.push({
      name: decodedName?.text ?? null,
      name_offset: nameOffset,
      symbol_class: symbolClass,
      symbol_class_code: symbolClassCode,
      weak,
    });
  }
  const omittedImportedSymbols =
    totalImportedSymbolCount - importedSymbols.length;
  if (
    availableImportedSymbols === totalImportedSymbolCount &&
    omittedImportedSymbols > 0
  )
    notes.add(
      `PEF loader lists ${totalImportedSymbolCount} imported symbols; ${omittedImportedSymbols} omitted past the inline ceiling of ${PEF_MAX_INLINE_IMPORTED_SYMBOLS}.`,
    );

  if (relocSectionCount > 0)
    notes.add(
      "PEF loader declares relocation instructions; relocations are not applied.",
    );

  // Export hash table -> export key table (4B each) -> exported symbol table (10B each).
  const exportedSymbols: PefExportedSymbolFacts[] = [];
  if (exportedSymbolCount > 0) {
    if (!exportHashPowerSupported) {
      notes.add(
        `PEF loader export hash table power ${exportHashTablePower} exceeds the supported bound.`,
      );
    } else {
      if (
        exportHashOffset < PEF_LOADER_HEADER_BYTES ||
        exportHashOffset > loaderBytes.length ||
        exportKeyOffset > loaderBytes.length ||
        exportSymbolOffset > loaderBytes.length
      ) {
        notes.add("PEF loader export table is truncated.");
      } else {
        const availableExportedSymbols = Math.min(
          exportedSymbolCount,
          Math.floor(
            (loaderBytes.length - exportSymbolOffset) /
              PEF_EXPORTED_SYMBOL_BYTES,
          ),
        );
        if (availableExportedSymbols < exportedSymbolCount)
          notes.add("PEF loader export table is truncated.");

        const exportedSymbolsToRead = Math.min(
          availableExportedSymbols,
          PEF_MAX_INLINE_EXPORTED_SYMBOLS,
        );
        for (let index = 0; index < exportedSymbolsToRead; index += 1) {
          const key = loaderReader.u32(
            exportKeyOffset + index * PEF_EXPORTED_KEY_BYTES,
          );
          const nameLength = (key >>> 16) & 0xffff;
          const recordBase =
            exportSymbolOffset + index * PEF_EXPORTED_SYMBOL_BYTES;
          const classAndName = loaderReader.u32(recordBase);
          const symbolValue = loaderReader.u32(recordBase + 4);
          const sectionIndexWord = loaderReader.i16(recordBase + 8);
          const symbolClassCode = (classAndName >>> 24) & 0xff;
          const symbolClass =
            SYMBOL_CLASS_BY_CODE[symbolClassCode] ?? "unknown";
          if (symbolClass === "unknown")
            notes.add(
              `PEF exported symbol ${index} has unknown symbol class ${symbolClassCode}.`,
            );
          checkExportedSymbolSection(
            index,
            sectionIndexWord,
            containerSectionCount,
            notes,
          );
          const nameOffset = classAndName & 0x00ff_ffff;
          const decodedName = readSizedString(
            stringTable,
            nameOffset,
            nameLength,
          );
          if (decodedName === undefined || decodedName === null)
            notes.add(
              `PEF exported symbol ${index} name at loader string offset ${nameOffset} (length ${nameLength}) could not be decoded.`,
            );
          exportedSymbols.push({
            name: decodedName ?? null,
            name_offset: nameOffset,
            name_length: nameLength,
            symbol_class: symbolClass,
            symbol_class_code: symbolClassCode,
            symbol_value: symbolValue,
            section_index: sectionIndexWord,
          });
        }
        const omittedExported = exportedSymbolCount - exportedSymbols.length;
        if (
          availableExportedSymbols === exportedSymbolCount &&
          omittedExported > 0
        )
          notes.add(
            `PEF loader lists ${exportedSymbolCount} exported symbols; ${omittedExported} omitted past the inline ceiling of ${PEF_MAX_INLINE_EXPORTED_SYMBOLS}.`,
          );
      }
    }
  }

  return {
    section_index: sectionIndex,
    main_section: mainSection,
    main_offset: mainOffset,
    init_section: initSection,
    init_offset: initOffset,
    term_section: termSection,
    term_offset: termOffset,
    imported_library_count: importedLibraryCount,
    total_imported_symbol_count: totalImportedSymbolCount,
    reloc_section_count: relocSectionCount,
    reloc_instr_offset: relocInstrOffset,
    loader_strings_offset: loaderStringsOffset,
    export_hash_offset: exportHashOffset,
    export_hash_table_power: exportHashTablePower,
    exported_symbol_count: exportedSymbolCount,
    imported_libraries: importedLibraries,
    omitted_imported_libraries: importedLibraryCount - importedLibraries.length,
    imported_symbols: importedSymbols,
    omitted_imported_symbols: totalImportedSymbolCount - importedSymbols.length,
    exported_symbols: exportedSymbols,
    omitted_exported_symbols: exportedSymbolCount - exportedSymbols.length,
  };
};

/**
 * Inspect a Classic Mac OS PEF (`Joy!peff`) container offline.
 * All multi-byte fields are big-endian per Mac OS Runtime Architectures Chapter 8.
 */
export const inspectApplePef = async (
  source: PefByteSource,
): Promise<PefInspection> => {
  if (source.length < PEF_PREFIX_BYTES)
    return {
      kind: "unrecognized",
      detail: `File is ${source.length} bytes, shorter than the 8-byte Joy!peff signature.`,
    };

  const prefix = await readExact(source, 0, PEF_PREFIX_BYTES, "magic");
  if (!hasApplePefMagic(prefix))
    return {
      kind: "unrecognized",
      detail: "Leading 8 bytes do not match the Joy!peff signature.",
    };

  if (source.length < PEF_CONTAINER_HEADER_BYTES)
    throw truncatedInput(
      FORMAT,
      `PEF container header requires ${PEF_CONTAINER_HEADER_BYTES} bytes, but file is ${source.length} bytes.`,
      {
        offset: 0,
        field: "header",
        extent: {
          availableBytes: source.length,
          requiredBytes: PEF_CONTAINER_HEADER_BYTES,
        },
      },
    );

  const header = await readExact(
    source,
    0,
    PEF_CONTAINER_HEADER_BYTES,
    "header",
  );
  const headerReader = new BinaryReader(header, false, FORMAT);
  const notes = new Notes();

  const archBytes = header.subarray(8, 12);
  const architecture = decodeFourCharCode(archBytes);
  const isStandardArch =
    architecture !== null && STANDARD_ARCHITECTURES.has(architecture);
  const architectureHex = isStandardArch ? null : bytesToHex(archBytes);
  if (!isStandardArch)
    notes.add(
      `PEF container declares non-standard architecture 0x${architectureHex ?? ""}${architecture === null ? "" : ` (${architecture})`}.`,
    );

  const formatVersion = headerReader.u32(12);
  if (formatVersion !== 1)
    notes.add(
      `PEF container format version ${formatVersion} is not standard version 1.`,
    );

  const dateTimeStamp = headerReader.u32(16);
  const dateTimeStampIso = hfsTimestampToIso(dateTimeStamp);
  const oldDefVersion = headerReader.u32(20);
  const oldImpVersion = headerReader.u32(24);
  const currentVersion = headerReader.u32(28);
  const sectionCount = headerReader.u16(32);
  const instSectionCount = headerReader.u16(34);
  // Instantiated sections are a subset of all sections, so a larger count is a
  // contradictory header; both values are kept and the conflict is reported.
  if (instSectionCount > sectionCount)
    notes.add(
      `PEF container declares ${instSectionCount} instantiated sections, more than its ${sectionCount} total sections.`,
    );
  const reservedA = headerReader.u32(36);
  if (reservedA !== 0)
    notes.add("PEF container header has a non-zero reservedA field.");

  const sectionTableBytes = sectionCount * PEF_SECTION_HEADER_BYTES;
  const sectionTableEnd = PEF_CONTAINER_HEADER_BYTES + sectionTableBytes;
  if (sectionTableEnd > source.length)
    throw truncatedInput(
      FORMAT,
      `PEF section header table requires ${sectionTableBytes} bytes at offset ${PEF_CONTAINER_HEADER_BYTES}, past the ${source.length}-byte file.`,
      {
        offset: PEF_CONTAINER_HEADER_BYTES,
        field: "sections",
        extent: {
          availableBytes: Math.max(
            0,
            source.length - PEF_CONTAINER_HEADER_BYTES,
          ),
          requiredBytes: sectionTableBytes,
        },
      },
    );

  // The declared table is checked against the file first, so a truncated
  // header table reports truncation rather than the section-count allowance.
  if (sectionCount > PEF_MAX_SECTIONS)
    throw decodeLimit(
      FORMAT,
      `PEF container declares ${sectionCount} sections, above the ${PEF_MAX_SECTIONS}-section allowance. This release has no runtime override.`,
      {
        name: PEF_SECTION_COUNT_LIMIT,
        maximum: PEF_MAX_SECTIONS,
        required: sectionCount,
      },
      { offset: 32, field: "sectionCount" },
    );

  const sectionTable = await readExact(
    source,
    PEF_CONTAINER_HEADER_BYTES,
    sectionTableBytes,
    "sections",
  );
  const sectionReader = new BinaryReader(sectionTable, false, FORMAT);

  interface RawSection {
    readonly index: number;
    readonly nameOffset: number;
    readonly defaultAddress: number;
    readonly totalSize: number;
    readonly unpackedSize: number;
    readonly packedSize: number;
    readonly containerOffset: number;
    readonly sectionKindCode: number;
    readonly sectionKind: PefSectionKind;
    readonly shareKindCode: number;
    readonly shareKind: PefShareKind;
    readonly alignmentPower: number;
    readonly alignmentBytes: number | null;
    readonly reservedA: number;
    readonly inBounds: boolean;
  }

  const rawSections: RawSection[] = [];
  let minSectionDataOffset: number | undefined;
  let hasNamedSection = false;

  for (let index = 0; index < sectionCount; index += 1) {
    const base = index * PEF_SECTION_HEADER_BYTES;
    const nameOffset = sectionReader.i32(base);
    const defaultAddress = sectionReader.u32(base + 4);
    const totalSize = sectionReader.u32(base + 8);
    const unpackedSize = sectionReader.u32(base + 12);
    const packedSize = sectionReader.u32(base + 16);
    const containerOffset = sectionReader.u32(base + 20);
    const sectionKindCode = sectionReader.u8(base + 24);
    const shareKindCode = sectionReader.u8(base + 25);
    const alignmentPower = sectionReader.u8(base + 26);
    const sectionReservedA = sectionReader.u8(base + 27);

    const sectionKind = SECTION_KIND_BY_CODE[sectionKindCode] ?? "unknown";
    if (sectionKind === "unknown")
      notes.add(
        `PEF section ${index} has unknown section kind ${sectionKindCode}.`,
      );
    const shareKind = SHARE_KIND_BY_CODE[shareKindCode] ?? "unknown";
    if (shareKind === "unknown")
      notes.add(
        `PEF section ${index} has unknown share kind ${shareKindCode}.`,
      );

    let alignmentBytes: number | null = null;
    if (alignmentPower <= 52) {
      alignmentBytes = 2 ** alignmentPower;
    } else {
      notes.add(
        `PEF section ${index} alignment exponent ${alignmentPower} exceeds exact integer range.`,
      );
    }

    if (sectionReservedA !== 0)
      notes.add(`PEF section ${index} header has a non-zero reservedA field.`);

    if (nameOffset >= 0) hasNamedSection = true;
    else if (nameOffset !== -1)
      notes.add(
        `PEF section ${index} has invalid negative name offset ${nameOffset}.`,
      );

    const inBounds =
      packedSize === 0 ||
      (Number.isSafeInteger(containerOffset + packedSize) &&
        containerOffset + packedSize <= source.length);
    if (packedSize > 0 && containerOffset < sectionTableEnd)
      notes.add(
        `PEF section ${index} overlaps the container or section header table.`,
      );
    if (!inBounds)
      notes.add(
        `PEF section ${index} declared range extends past the ${source.length}-byte file.`,
      );
    checkSectionSizes(
      index,
      sectionKind,
      totalSize,
      unpackedSize,
      packedSize,
      notes,
    );
    if (packedSize > 0 && containerOffset >= sectionTableEnd)
      minSectionDataOffset =
        minSectionDataOffset === undefined
          ? containerOffset
          : Math.min(minSectionDataOffset, containerOffset);

    rawSections.push({
      index,
      nameOffset,
      defaultAddress,
      totalSize,
      unpackedSize,
      packedSize,
      containerOffset,
      sectionKindCode,
      sectionKind,
      shareKindCode,
      shareKind,
      alignmentPower,
      alignmentBytes,
      reservedA: sectionReservedA,
      inBounds,
    });
  }

  // Read bounded section name table immediately following the section headers when needed.
  let nameTable: Buffer = Buffer.alloc(0);
  let maxResolvedNameEnd = 0;
  if (hasNamedSection) {
    const rawSpanEnd = Math.min(
      minSectionDataOffset ?? source.length,
      source.length,
    );
    const readableSpan = Math.min(
      Math.max(0, rawSpanEnd - sectionTableEnd),
      PEF_MAX_LOADER_BYTES,
    );
    if (readableSpan > 0)
      nameTable = await readExact(
        source,
        sectionTableEnd,
        readableSpan,
        "sectionNameTable",
      );
  }

  const sections: PefSectionFacts[] = [];
  for (const raw of rawSections) {
    let name: string | null = null;
    if (raw.nameOffset >= 0) {
      const decoded = readNullTerminatedString(nameTable, raw.nameOffset);
      if (decoded === undefined || decoded.text === null) {
        notes.add(
          `PEF section ${raw.index} name at offset ${raw.nameOffset} could not be decoded.`,
        );
      } else {
        name = decoded.text;
      }
      // A located NUL terminator bounds the stored name even when its bytes are
      // not valid UTF-8, so the fallback header extent still covers the name.
      if (decoded !== undefined) {
        maxResolvedNameEnd = Math.max(
          maxResolvedNameEnd,
          raw.nameOffset + decoded.byteLength + 1,
        );
      }
    }

    if (raw.sectionKind === "pattern-initialized-data")
      notes.add(
        "PEF pattern-initialized data (pidata) sections are exposed as stored opcodes and are not expanded.",
      );

    sections.push({
      index: raw.index,
      name,
      name_offset: raw.nameOffset,
      default_address: raw.defaultAddress,
      total_size: raw.totalSize,
      unpacked_size: raw.unpackedSize,
      packed_size: raw.packedSize,
      container_offset: raw.containerOffset,
      section_kind: raw.sectionKind,
      section_kind_code: raw.sectionKindCode,
      share_kind: raw.shareKind,
      share_kind_code: raw.shareKindCode,
      alignment_power: raw.alignmentPower,
      alignment_bytes: raw.alignmentBytes,
      reserved_a: raw.reservedA,
      in_bounds: raw.inBounds,
    });
  }

  // Parse the first loader section (section_kind === "loader"), if present.
  let loader: PefLoaderFacts | null = null;
  const loaderSections = sections.filter(
    (section) => section.section_kind === "loader",
  );
  if (loaderSections.length > 1)
    notes.add(
      "PEF container declares multiple loader sections; only the first loader section was parsed.",
    );
  const firstLoader = loaderSections[0];
  if (firstLoader !== undefined) {
    if (!firstLoader.in_bounds) {
      notes.add(
        `PEF loader section ${firstLoader.index} extends past the end of the file and could not be parsed.`,
      );
    } else if (firstLoader.packed_size > PEF_MAX_LOADER_BYTES) {
      throw decodeLimit(
        FORMAT,
        `PEF loader section ${firstLoader.index} is ${firstLoader.packed_size} bytes, above the ${PEF_MAX_LOADER_BYTES}-byte read allowance. This release has no runtime override.`,
        {
          name: PEF_LOADER_BYTES_LIMIT,
          maximum: PEF_MAX_LOADER_BYTES,
          required: firstLoader.packed_size,
        },
        { offset: firstLoader.container_offset, field: "loader" },
      );
    } else {
      // An empty loader stores nothing, so its offset is never read and an
      // unused offset past EOF cannot drop the other section facts.
      const loaderBytes =
        firstLoader.packed_size === 0
          ? Buffer.alloc(0)
          : await readExact(
              source,
              firstLoader.container_offset,
              firstLoader.packed_size,
              "loader",
            );
      loader = parseLoaderSection(
        firstLoader.index,
        sectionCount,
        loaderBytes,
        notes,
      );
    }
  }

  const headerEnd = hasNamedSection
    ? minSectionDataOffset !== undefined &&
      minSectionDataOffset <= source.length &&
      minSectionDataOffset - sectionTableEnd <= PEF_MAX_LOADER_BYTES
      ? minSectionDataOffset
      : sectionTableEnd + maxResolvedNameEnd
    : sectionTableEnd;

  const entries: PefEntryFact[] = [
    {
      role: "header",
      path: "header.bin",
      offset: 0,
      length: headerEnd,
      executable: false,
      in_bounds: true,
      section_index: null,
      section_kind: null,
      default_address: null,
      total_size: null,
      unpacked_size: null,
      packed_size: null,
      alignment_power: null,
      limitations: [],
    },
  ];

  for (const section of sections) {
    if (section.packed_size === 0) continue;
    const entryLimitations = section.in_bounds
      ? []
      : [
          `PEF section ${section.index} declared range (${section.container_offset} + ${section.packed_size}) extends past the ${source.length}-byte file and cannot be opened.`,
        ];
    entries.push({
      role: "section",
      path: sectionEntryPath(section.index, section.section_kind, section.name),
      offset: section.container_offset,
      length: section.packed_size,
      executable:
        section.section_kind_code === 0 || section.section_kind_code === 6,
      in_bounds: section.in_bounds,
      section_index: section.index,
      section_kind: section.section_kind,
      default_address: section.default_address,
      total_size: section.total_size,
      unpacked_size: section.unpacked_size,
      packed_size: section.packed_size,
      alignment_power: section.alignment_power,
      limitations: entryLimitations,
    });
  }

  return {
    kind: "apple-pef",
    facts: {
      kind: "apple-pef",
      tag1: "Joy!",
      tag2: "peff",
      architecture,
      architecture_hex: architectureHex,
      format_version: formatVersion,
      date_time_stamp: dateTimeStamp,
      date_time_stamp_iso: dateTimeStampIso,
      old_def_version: oldDefVersion,
      old_imp_version: oldImpVersion,
      current_version: currentVersion,
      section_count: sectionCount,
      inst_section_count: instSectionCount,
      reserved_a: reservedA,
      sections,
      loader,
    },
    entries,
    limitations: notes.items,
  };
};
