import { BinaryReader } from "../binaryContainer.js";
import { boundedList } from "../boundedList.js";
import { firstKeyed, keyedBy } from "../keyedCollection.js";
import type {
  ElfDynamicLoadBaseCandidate,
  ElfDynamicRelocation,
  ElfDynamicSymbol,
  ElfDynamicTable,
} from "./firmwareArchitectureCandidates.js";

/** Dynamic tables one scan retains; later tables are counted. */
export const MAX_RETAINED_DYNAMIC_TABLES = 8;
/** Load-address candidates retained per dynamic table, best first. */
export const MAX_DYNAMIC_BASE_CANDIDATES = 4;
/** Entries read from one dynamic table before it is rejected as unterminated. */
export const MAX_DYNAMIC_ENTRIES = 512;
/** Dynamic symbols retained per load-address candidate; the rest are counted. */
export const MAX_RETAINED_DYNAMIC_SYMBOLS = 1024;
/** Relocations retained per load-address candidate; the rest are counted. */
export const MAX_RETAINED_DYNAMIC_RELOCATIONS = 1024;
/** Symbols read from one dynamic symbol table. */
const MAX_DYNAMIC_SYMBOLS = 65_536;
/** Characters read from one symbol name. */
const MAX_SYMBOL_NAME = 1024;

const DT_NULL = 0;
const DT_HASH = 4;
const DT_STRTAB = 5;
const DT_SYMTAB = 6;
const DT_RELA = 7;
const DT_RELASZ = 8;
const DT_RELAENT = 9;
const DT_STRSZ = 10;
const DT_SYMENT = 11;
const DT_REL = 17;
const DT_RELSZ = 18;
const DT_RELENT = 19;
const DT_PLTREL = 20;
const DT_JMPREL = 23;
const DT_PLTRELSZ = 2;
const DT_GNU_HASH = 0x6ffffef5;

const TAG_NAMES: Readonly<Record<number, string>> = {
  0: "NULL",
  1: "NEEDED",
  2: "PLTRELSZ",
  3: "PLTGOT",
  4: "HASH",
  5: "STRTAB",
  6: "SYMTAB",
  7: "RELA",
  8: "RELASZ",
  9: "RELAENT",
  10: "STRSZ",
  11: "SYMENT",
  12: "INIT",
  13: "FINI",
  14: "SONAME",
  15: "RPATH",
  16: "SYMBOLIC",
  17: "REL",
  18: "RELSZ",
  19: "RELENT",
  20: "PLTREL",
  21: "DEBUG",
  22: "TEXTREL",
  23: "JMPREL",
  24: "BIND_NOW",
  25: "INIT_ARRAY",
  26: "FINI_ARRAY",
  27: "INIT_ARRAYSZ",
  28: "FINI_ARRAYSZ",
  29: "RUNPATH",
  30: "FLAGS",
  32: "PREINIT_ARRAY",
  33: "PREINIT_ARRAYSZ",
  34: "SYMTAB_SHNDX",
  35: "RELRSZ",
  36: "RELR",
  37: "RELRENT",
  0x6ffffef5: "GNU_HASH",
  0x6ffffff0: "VERSYM",
  0x6ffffff9: "RELACOUNT",
  0x6ffffffa: "RELCOUNT",
  0x6ffffffb: "FLAGS_1",
  0x6ffffffc: "VERDEF",
  0x6ffffffd: "VERDEFNUM",
  0x6ffffffe: "VERNEED",
  0x6fffffff: "VERNEEDNUM",
};

/** Tags whose value is an address inside the image. */
const POINTER_TAGS: ReadonlySet<number> = new Set([
  3, 4, 5, 6, 7, 12, 13, 17, 23, 25, 26, 32, 36, 0x6ffffef5, 0x6ffffff0,
  0x6ffffffc, 0x6ffffffe,
]);

const SYMBOL_TYPES: Readonly<Record<number, string>> = {
  0: "notype",
  1: "object",
  2: "func",
  3: "section",
  4: "file",
  5: "common",
  6: "tls",
  10: "gnu_ifunc",
};
const SYMBOL_BINDINGS: Readonly<Record<number, string>> = {
  0: "local",
  1: "global",
  2: "weak",
  10: "gnu_unique",
};

interface Layout {
  readonly elfClass: 32 | 64;
  readonly byteOrder: "little" | "big";
  /** Bytes in one Elf_Dyn, Elf_Sym, Elf_Rel and Elf_Rela entry. */
  readonly dyn: number;
  readonly sym: number;
  readonly rel: number;
  readonly rela: number;
  /** Reads the scanned bytes in this layout's byte order. */
  readonly reader: BinaryReader;
}

const FORMAT = "elf-dynamic-table";

/** The four ELF class and byte-order layouts over one scanned buffer. */
const layoutsOf = (bytes: Buffer): readonly Layout[] => {
  const little = new BinaryReader(bytes, true, FORMAT);
  const big = new BinaryReader(bytes, false, FORMAT);
  const wide = { elfClass: 64, dyn: 16, sym: 24, rel: 16, rela: 24 } as const;
  const narrow = { elfClass: 32, dyn: 8, sym: 16, rel: 8, rela: 12 } as const;
  return [
    { ...wide, byteOrder: "little", reader: little },
    { ...wide, byteOrder: "big", reader: big },
    { ...narrow, byteOrder: "little", reader: little },
    { ...narrow, byteOrder: "big", reader: big },
  ];
};

// Every caller checks its range against the buffer before reading.
const u16 = (_bytes: Buffer, at: number, layout: Layout): number =>
  layout.reader.u16(at);
const u32 = (_bytes: Buffer, at: number, layout: Layout): number =>
  layout.reader.u32(at);
/** One ELF word of the layout's class, unsigned. */
const word = (_bytes: Buffer, at: number, layout: Layout): bigint =>
  layout.reader.word(at, layout.elfClass);
const signedWord = (_bytes: Buffer, at: number, layout: Layout): bigint =>
  layout.elfClass === 64
    ? layout.reader.i64(at)
    : BigInt(layout.reader.i32(at));

const hex = (value: bigint): string => `0x${value.toString(16)}`;
const signedHex = (value: bigint): string =>
  value < 0n ? `-0x${(-value).toString(16)}` : hex(value);

const knownTag = (tag: number): boolean =>
  (tag >= 0 && tag <= 37 && tag !== 31) ||
  (tag >= 0x6ffffd00 && tag <= 0x7fffffff);

/**
 * The tag word at `at` as a number, or undefined when no known tag fits it.
 * Read without BigInt: most offsets of a scan fail here.
 */
const tagAt = (
  bytes: Buffer,
  at: number,
  layout: Layout,
): number | undefined => {
  let tag: number;
  if (layout.elfClass === 32) tag = u32(bytes, at, layout);
  else {
    const little = layout.byteOrder === "little";
    if (u32(bytes, little ? at + 4 : at, layout) !== 0) return undefined;
    tag = u32(bytes, little ? at : at + 4, layout);
  }
  return knownTag(tag) ? tag : undefined;
};

interface DynamicEntry {
  readonly tag: number;
  readonly value: bigint;
}

/**
 * Read a terminated dynamic table at `offset`, or undefined when the words
 * there are not one. A table must name its symbol and string tables, give the
 * string table size and declare the symbol entry size of its class.
 */
const readDynamicTable = (
  bytes: Buffer,
  offset: number,
  layout: Layout,
): DynamicEntry[] | undefined => {
  const half = layout.dyn / 2;
  const entries: DynamicEntry[] = [];
  const seen = new Set<number>();
  for (let index = 0; index < MAX_DYNAMIC_ENTRIES; index += 1) {
    const at = offset + index * layout.dyn;
    if (at + layout.dyn > bytes.length) return undefined;
    const tag = tagAt(bytes, at, layout);
    if (tag === undefined) return undefined;
    if (tag === DT_NULL) {
      if (
        !seen.has(DT_SYMTAB) ||
        !seen.has(DT_STRTAB) ||
        !seen.has(DT_STRSZ) ||
        !seen.has(DT_SYMENT)
      )
        return undefined;
      return entries;
    }
    const value = word(bytes, at + half, layout);
    if (
      seen.has(tag) &&
      (tag === DT_SYMTAB ||
        tag === DT_STRTAB ||
        tag === DT_STRSZ ||
        tag === DT_SYMENT)
    )
      return undefined;
    if (tag === DT_SYMENT && value !== BigInt(layout.sym)) return undefined;
    if (tag === DT_STRSZ && (value === 0n || value > BigInt(bytes.length)))
      return undefined;
    seen.add(tag);
    entries.push({ tag, value });
  }
  return undefined;
};

const entryValue = (
  entries: readonly DynamicEntry[],
  tag: number,
): bigint | undefined =>
  firstKeyed(
    keyedBy(entries, (entry) => entry.tag),
    tag,
    "The dynamic linker reads the first entry of a tag.",
  )?.value;

/** File offset of `address` for load base `base`, when it lies in `size` bytes. */
const fileOffsetOf = (
  address: bigint,
  base: bigint,
  size: number,
): number | undefined => {
  const offset = address - base;
  return offset >= 0n && offset < BigInt(size) ? Number(offset) : undefined;
};

/** True when the entry at `at` is all zero, which only symbol 0 may be. */
const zeroEntry = (bytes: Buffer, at: number, size: number): boolean => {
  for (let index = 0; index < size; index += 1)
    if (bytes[at + index] !== 0) return false;
  return true;
};

const printableName = (
  bytes: Buffer,
  start: number,
  end: number,
): string | undefined => {
  let at = start;
  while (at < end && at - start <= MAX_SYMBOL_NAME) {
    const byte = bytes[at]!;
    if (byte === 0) return bytes.toString("latin1", start, at);
    if (byte < 0x20 || byte > 0x7e) return undefined;
    at += 1;
  }
  return undefined;
};

interface RawSymbol {
  readonly name: string;
  readonly value: bigint;
  readonly size: bigint;
  readonly info: number;
  readonly shndx: number;
}

const readSymbol = (
  bytes: Buffer,
  at: number,
  layout: Layout,
): Omit<RawSymbol, "name"> & { readonly nameOffset: number } =>
  layout.elfClass === 64
    ? {
        nameOffset: u32(bytes, at, layout),
        info: bytes[at + 4]!,
        shndx: u16(bytes, at + 6, layout),
        value: word(bytes, at + 8, layout),
        size: word(bytes, at + 16, layout),
      }
    : {
        nameOffset: u32(bytes, at, layout),
        value: BigInt(u32(bytes, at + 4, layout)),
        size: BigInt(u32(bytes, at + 8, layout)),
        info: bytes[at + 12]!,
        shndx: u16(bytes, at + 14, layout),
      };

/**
 * Symbols 1..count-1 at `symtab`, or undefined when any of them does not name
 * a printable string inside the string table. Entry 0 must be all zero.
 */
const readSymbols = (
  bytes: Buffer,
  symtab: number,
  count: number,
  strtab: number,
  strsz: number,
  layout: Layout,
): RawSymbol[] | undefined => {
  if (symtab + layout.sym > bytes.length) return undefined;
  if (!zeroEntry(bytes, symtab, layout.sym)) return undefined;
  const symbols: RawSymbol[] = [];
  for (let index = 1; index < count; index += 1) {
    const at = symtab + index * layout.sym;
    if (at + layout.sym > bytes.length || zeroEntry(bytes, at, layout.sym))
      return undefined;
    const raw = readSymbol(bytes, at, layout);
    if (raw.nameOffset >= strsz) return undefined;
    const name = printableName(bytes, strtab + raw.nameOffset, strtab + strsz);
    if (name === undefined) return undefined;
    symbols.push({
      name,
      value: raw.value,
      size: raw.size,
      info: raw.info,
      shndx: raw.shndx,
    });
  }
  return symbols;
};

/**
 * Symbols in the table: the DT_HASH chain count when the hash table is in the
 * file, else the entries before a following string table, else the run of
 * entries that name strings.
 */
const symbolCount = (
  bytes: Buffer,
  entries: readonly DynamicEntry[],
  base: bigint,
  symtab: number,
  strtab: number,
  strsz: number,
  layout: Layout,
): { count: number; source: "dt-hash" | "strtab-gap" | "walk" } => {
  const hash = entryValue(entries, DT_HASH);
  const hashOffset =
    hash === undefined ? undefined : fileOffsetOf(hash, base, bytes.length);
  if (hashOffset !== undefined && hashOffset + 8 <= bytes.length) {
    const nchain = u32(bytes, hashOffset + 4, layout);
    if (nchain > 0 && nchain <= MAX_DYNAMIC_SYMBOLS)
      return { count: nchain, source: "dt-hash" };
  }
  if (strtab > symtab) {
    const gap = Math.floor((strtab - symtab) / layout.sym);
    if (gap > 0 && gap <= MAX_DYNAMIC_SYMBOLS)
      return { count: gap, source: "strtab-gap" };
  }
  let count = 1;
  while (count < MAX_DYNAMIC_SYMBOLS) {
    const at = symtab + count * layout.sym;
    if (at + layout.sym > bytes.length || zeroEntry(bytes, at, layout.sym))
      break;
    const raw = readSymbol(bytes, at, layout);
    if (
      raw.nameOffset >= strsz ||
      printableName(bytes, strtab + raw.nameOffset, strtab + strsz) ===
        undefined
    )
      break;
    count += 1;
  }
  return { count, source: "walk" };
};

const SHN_UNDEF = 0;
const SHN_ABS = 0xfff1;

const locate = (
  address: bigint,
  base: bigint,
  fileBytes: number,
): {
  readonly location: ElfDynamicRelocation["location"];
  readonly file_offset: number | null;
} => {
  if (address < base) return { location: "before-start", file_offset: null };
  const offset = address - base;
  return offset < BigInt(fileBytes)
    ? { location: "in-file", file_offset: Number(offset) }
    : { location: "past-end", file_offset: null };
};

const projectSymbol = (
  symbol: RawSymbol,
  base: bigint,
  fileBytes: number,
): ElfDynamicSymbol => {
  const type = symbol.info & 0xf;
  const binding = symbol.info >> 4;
  const placement =
    symbol.shndx === SHN_UNDEF
      ? { location: "undefined" as const, file_offset: null }
      : symbol.shndx === SHN_ABS
        ? { location: "absolute" as const, file_offset: null }
        : locate(symbol.value, base, fileBytes);
  return {
    name: symbol.name,
    address: hex(symbol.value),
    size: hex(symbol.size),
    type: SYMBOL_TYPES[type] ?? `type_${String(type)}`,
    binding: SYMBOL_BINDINGS[binding] ?? `binding_${String(binding)}`,
    section_index: symbol.shndx,
    ...placement,
  };
};

const readRelocations = (
  bytes: Buffer,
  entries: readonly DynamicEntry[],
  base: bigint,
  fileBytes: number,
  symbols: readonly RawSymbol[],
  layout: Layout,
): { relocations: ElfDynamicRelocation[]; unread: string[] } => {
  const relocations: ElfDynamicRelocation[] = [];
  const unread: string[] = [];
  const pltrel = entryValue(entries, DT_PLTREL);
  const tables: {
    table: ElfDynamicRelocation["table"];
    address: bigint | undefined;
    size: bigint | undefined;
    entrySize: number;
    addend: boolean;
  }[] = [
    {
      table: "rela",
      address: entryValue(entries, DT_RELA),
      size: entryValue(entries, DT_RELASZ),
      entrySize: Number(entryValue(entries, DT_RELAENT) ?? BigInt(layout.rela)),
      addend: true,
    },
    {
      table: "rel",
      address: entryValue(entries, DT_REL),
      size: entryValue(entries, DT_RELSZ),
      entrySize: Number(entryValue(entries, DT_RELENT) ?? BigInt(layout.rel)),
      addend: false,
    },
    {
      table: "jmprel",
      address: entryValue(entries, DT_JMPREL),
      size: entryValue(entries, DT_PLTRELSZ),
      entrySize: pltrel === 7n ? layout.rela : layout.rel,
      addend: pltrel === 7n,
    },
  ];
  for (const { table, address, size, entrySize, addend } of tables) {
    if (address === undefined || size === undefined) continue;
    const start = fileOffsetOf(address, base, bytes.length);
    const expected = addend ? layout.rela : layout.rel;
    if (
      start === undefined ||
      entrySize !== expected ||
      size > BigInt(bytes.length - start)
    ) {
      unread.push(table);
      continue;
    }
    for (
      let at = start;
      at + entrySize <= start + Number(size);
      at += entrySize
    ) {
      const offset = word(bytes, at, layout);
      const info = word(bytes, at + layout.rel / 2, layout);
      const symbolIndex =
        layout.elfClass === 64 ? Number(info >> 32n) : Number(info >> 8n);
      const type =
        layout.elfClass === 64
          ? Number(info & 0xffffffffn)
          : Number(info & 0xffn);
      relocations.push({
        table,
        address: hex(offset),
        type,
        symbol:
          symbolIndex === 0 ? null : (symbols[symbolIndex - 1]?.name ?? null),
        symbol_index: symbolIndex,
        addend: addend
          ? signedHex(signedWord(bytes, at + layout.rel, layout))
          : null,
        location: locate(offset, base, fileBytes).location,
      });
    }
  }
  return { relocations, unread };
};

/** Aligned words in the file that hold `address`, such as a GOT's _DYNAMIC slot. */
const countWordsEqualTo = (
  bytes: Buffer,
  address: bigint,
  layout: Layout,
): number => {
  const width = layout.elfClass / 8;
  let count = 0;
  for (let at = 0; at + width <= bytes.length; at += width)
    if (word(bytes, at, layout) === address) count += 1;
  return count;
};

/**
 * Load bases under which the table's string and symbol tables decode, with
 * the checks each one passes. File offset 0 maps to the base address.
 */
const loadBaseCandidates = (
  bytes: Buffer,
  fileBytes: number,
  tableOffset: number,
  entries: readonly DynamicEntry[],
  layout: Layout,
): { candidates: ElfDynamicLoadBaseCandidate[]; omitted: number } => {
  const symtabAddress = entryValue(entries, DT_SYMTAB)!;
  const strtabAddress = entryValue(entries, DT_STRTAB)!;
  const strsz = Number(entryValue(entries, DT_STRSZ)!);
  const found: ElfDynamicLoadBaseCandidate[] = [];
  // The string table lies `delta` bytes from the symbol table at any base, so
  // both must fit in the file; outside that range no base can decode them.
  const deltaBig = strtabAddress - symtabAddress;
  if (deltaBig <= -BigInt(bytes.length) || deltaBig >= BigInt(bytes.length))
    return { candidates: [], omitted: 0 };
  const delta = Number(deltaBig);
  const first = Math.max(0, -delta);
  const last = Math.min(
    bytes.length - 2 * layout.sym,
    bytes.length - strsz - delta,
  );
  for (let symtab = first; symtab <= last; symtab += 1) {
    const strtab = symtab + delta;
    if (bytes[strtab] !== 0 || bytes[strtab + strsz - 1] !== 0) continue;
    if (
      symtab + 2 * layout.sym > bytes.length ||
      !zeroEntry(bytes, symtab, layout.sym) ||
      zeroEntry(bytes, symtab + layout.sym, layout.sym)
    )
      continue;
    const base = symtabAddress - BigInt(symtab);
    if (base < 0n) continue;
    const { count, source } = symbolCount(
      bytes,
      entries,
      base,
      symtab,
      strtab,
      strsz,
      layout,
    );
    if (count < 2) continue;
    const symbols = readSymbols(bytes, symtab, count, strtab, strsz, layout);
    if (symbols === undefined || !symbols.some((symbol) => symbol.name !== ""))
      continue;
    found.push(
      describeCandidate(
        bytes,
        fileBytes,
        tableOffset,
        entries,
        layout,
        base,
        symbols,
        source,
      ),
    );
  }
  found.sort(
    (left, right) =>
      right.checks.filter((check) => check.passed).length -
        left.checks.filter((check) => check.passed).length ||
      (BigInt(left.base_address) < BigInt(right.base_address) ? -1 : 1),
  );
  const bounded = boundedList(found, MAX_DYNAMIC_BASE_CANDIDATES);
  return { candidates: [...bounded.items], omitted: bounded.omitted };
};

const describeCandidate = (
  bytes: Buffer,
  fileBytes: number,
  tableOffset: number,
  entries: readonly DynamicEntry[],
  layout: Layout,
  base: bigint,
  symbols: readonly RawSymbol[],
  countSource: "dt-hash" | "strtab-gap" | "walk",
): ElfDynamicLoadBaseCandidate => {
  const dynamicAddress = base + BigInt(tableOffset);
  const pointers = entries.filter(
    (entry) => POINTER_TAGS.has(entry.tag) && entry.value !== 0n,
  );
  const outside = pointers.filter(
    (entry) => fileOffsetOf(entry.value, base, fileBytes) === undefined,
  );
  const dynamicSymbol = firstKeyed(
    keyedBy(symbols, (symbol) => symbol.name),
    "_DYNAMIC",
    "A dynamic symbol table defines _DYNAMIC once; the first definition is read.",
  );
  const references = countWordsEqualTo(bytes, dynamicAddress, layout);
  const { relocations, unread } = readRelocations(
    bytes,
    entries,
    base,
    fileBytes,
    symbols,
    layout,
  );
  const relocationsBefore = relocations.filter(
    (relocation) => relocation.location === "before-start",
  ).length;
  const checks: ElfDynamicLoadBaseCandidate["checks"] = [
    {
      check: "symbol-names-resolve",
      passed: true,
      detail: `${String(symbols.length)} dynamic symbol(s) name NUL-terminated printable strings inside the string table; count from ${countSource}.`,
    },
    {
      check: "pointers-in-file",
      passed: outside.length === 0,
      detail:
        outside.length === 0
          ? `All ${String(pointers.length)} address-valued dynamic entries fall inside the file.`
          : `Outside the file: ${outside.map((entry) => `${TAG_NAMES[entry.tag] ?? String(entry.tag)}=${hex(entry.value)}`).join(", ")}.`,
    },
    {
      check: "dynamic-address-referenced",
      passed: references > 0,
      detail:
        references > 0
          ? `${String(references)} aligned word(s) hold the table's own address ${hex(dynamicAddress)}, as a GOT _DYNAMIC slot does.`
          : `No aligned word holds the table's own address ${hex(dynamicAddress)}.`,
    },
  ];
  if (dynamicSymbol !== undefined)
    checks.push({
      check: "dynamic-symbol",
      passed: dynamicSymbol.value === dynamicAddress,
      detail: `Dynamic symbol _DYNAMIC is ${hex(dynamicSymbol.value)}; the table is at ${hex(dynamicAddress)}.`,
    });
  if (relocations.length > 0)
    checks.push({
      check: "relocations-not-before-start",
      passed: relocationsBefore === 0,
      detail: `${String(relocations.length - relocationsBefore)} of ${String(relocations.length)} relocation target(s) are at or after the base address.`,
    });
  const projected = symbols.map((symbol) =>
    projectSymbol(symbol, base, fileBytes),
  );
  const keptSymbols = boundedList(projected, MAX_RETAINED_DYNAMIC_SYMBOLS);
  const keptRelocations = boundedList(
    relocations,
    MAX_RETAINED_DYNAMIC_RELOCATIONS,
  );
  return {
    base_address: hex(base),
    dynamic_address: hex(dynamicAddress),
    checks,
    symbols: {
      total: projected.length,
      omitted: keptSymbols.omitted,
      items: [...keptSymbols.items],
    },
    relocations: {
      total: relocations.length,
      omitted: keptRelocations.omitted,
      unread_tables: unread,
      items: [...keptRelocations.items],
    },
  };
};

/** A known tag's top byte: 0 for generic tags, 0x6f-0x7f for OS and processor tags. */
const tagTopByte = (byte: number): boolean =>
  byte === 0 || (byte >= 0x6f && byte <= 0x7f);

/**
 * Whether any layout's first entry could hold a known, non-null tag at
 * `offset`. Rejects most offsets from four bytes before a layout is parsed.
 */
const mayStartTable = (bytes: Buffer, offset: number): boolean => {
  const little = tagTopByte(bytes[offset + 3]!);
  const big = tagTopByte(bytes[offset]!);
  if (!little && !big) return false;
  // A table never starts with DT_NULL, which every layout reads as zero
  // bytes at the start of its first tag word.
  return (
    bytes[offset] !== 0 ||
    bytes[offset + 1] !== 0 ||
    bytes[offset + 2] !== 0 ||
    bytes[offset + 3] !== 0 ||
    bytes[offset + 4] !== 0 ||
    bytes[offset + 5] !== 0 ||
    bytes[offset + 6] !== 0 ||
    bytes[offset + 7] !== 0
  );
};

export interface ElfDynamicScanResult {
  readonly examined_bytes: number;
  readonly total: number;
  readonly omitted: number;
  readonly items: ElfDynamicTable[];
}

/**
 * Find ELF dynamic tables left in a headerless image, such as the output of
 * `objcopy -O binary` from a PIE link, and the load addresses under which
 * their symbol and string tables decode. Tables are tried at 4-byte file
 * alignment in each ELF class and byte order.
 */
export const scanElfDynamicTables = (
  bytes: Buffer,
  fileBytes: number,
  checkActive?: () => void,
): ElfDynamicScanResult => {
  const tables: ElfDynamicTable[] = [];
  const layouts = layoutsOf(bytes);
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    if ((offset & 0xffff) === 0) checkActive?.();
    if (!mayStartTable(bytes, offset)) {
      offset += 4;
      continue;
    }
    let matched: { layout: Layout; entries: DynamicEntry[] } | undefined;
    for (const layout of layouts) {
      const entries = readDynamicTable(bytes, offset, layout);
      if (entries !== undefined) {
        matched = { layout, entries };
        break;
      }
    }
    if (matched === undefined) {
      offset += 4;
      continue;
    }
    const { layout, entries } = matched;
    const end = offset + (entries.length + 1) * layout.dyn;
    const bases = loadBaseCandidates(bytes, fileBytes, offset, entries, layout);
    tables.push({
      file_offset: offset,
      end,
      elf_class: layout.elfClass,
      byte_order: layout.byteOrder,
      entries: entries.map((entry) => ({
        tag: TAG_NAMES[entry.tag] ?? hex(BigInt(entry.tag)),
        value: hex(entry.value),
      })),
      load_base_candidates: bases.candidates,
      omitted_load_base_candidates: bases.omitted,
    });
    offset = end;
  }
  const bounded = boundedList(tables, MAX_RETAINED_DYNAMIC_TABLES);
  return {
    examined_bytes: bytes.length,
    total: tables.length,
    omitted: bounded.omitted,
    items: [...bounded.items],
  };
};
