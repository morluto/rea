import { hexLiteral } from "../hexLiteral.js";
import { BinaryReader } from "../binaryContainer.js";
import { FifoQueue } from "../../kernel/FifoQueue.js";
import {
  ELF_ANDROID_PACKED_RELOCATION_TABLES,
  readElfRelocationEntryAt,
} from "../elfRelocation.js";
import { readElfSymbolAt } from "../elfSymbol.js";
import { boundedList } from "../boundedList.js";
import { firstKeyed, keyedBy } from "../keyedCollection.js";
import type {
  ElfDynamicLoadBaseCandidate,
  ElfDynamicRelocation,
  ElfDynamicSymbol,
  ElfDynamicTable,
} from "./firmwareArchitectureCandidates.js";

export const MAX_RETAINED_DYNAMIC_TABLES = 8;
export const MAX_DYNAMIC_BASE_CANDIDATES = 4;
export const MAX_DYNAMIC_ENTRIES = 512;
export const MAX_RETAINED_DYNAMIC_SYMBOLS = 1024;
export const MAX_RETAINED_DYNAMIC_RELOCATIONS = 1024;
export const MAX_DYNAMIC_SYMBOLS = 65_536;
export const MAX_SYMBOL_NAME = 1024;
export const MAX_DECODED_PLACEMENTS = 64;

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
const DT_RELR = 36;
const DT_GNU_HASH = 0x6ffffef5;
const DT_MIPS_LOCAL_GOTNO = 0x7000000a;
const DT_MIPS_GOTSYM = 0x70000013;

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
  readonly dyn: number;
  readonly sym: number;
  readonly rel: number;
  readonly rela: number;
  readonly reader: BinaryReader;
}

const FORMAT = "elf-dynamic-table";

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

const u32 = (_bytes: Buffer, at: number, layout: Layout): number =>
  layout.reader.u32(at);
const word = (_bytes: Buffer, at: number, layout: Layout): bigint =>
  layout.reader.word(at, layout.elfClass);

const signedHex = (value: bigint): string =>
  value < 0n ? `-0x${(-value).toString(16)}` : hexLiteral(value);

const ANDROID_PACKED_TAGS = new Set(
  ELF_ANDROID_PACKED_RELOCATION_TABLES.flatMap(([address, size]) => [
    Number(address),
    Number(size),
  ]),
);

const knownTag = (tag: number): boolean =>
  (tag >= 0 && tag <= 37 && tag !== 31) ||
  ANDROID_PACKED_TAGS.has(tag) ||
  (tag >= 0x6ffffd00 && tag <= 0x7fffffff);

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

type RequiredDynamicCounts = [number, number, number, number];

interface CachedDynamicEntry {
  readonly offset: number;
  readonly entry: DynamicEntry | undefined;
  readonly stop: "null" | "invalid" | undefined;
  readonly requiredBefore: Readonly<RequiredDynamicCounts>;
}

interface DynamicTableWindow {
  nextOffset: number;
  readonly required: RequiredDynamicCounts;
  readonly entries: FifoQueue<CachedDynamicEntry>;
  readonly stops: FifoQueue<CachedDynamicEntry>;
}

const REQUIRED_DYNAMIC_TAG_INDEX = new Map<number, 0 | 1 | 2 | 3>([
  [DT_SYMTAB, 0],
  [DT_STRTAB, 1],
  [DT_STRSZ, 2],
  [DT_SYMENT, 3],
]);

interface RecognizedDynamicTable {
  readonly end: number;
  readonly entries: DynamicEntry[] | undefined;
}

const createDynamicTableRecognizer = (
  bytes: Buffer,
  fileBytes: number,
): ((
  offset: number,
  layout: Layout,
  retainEntries: boolean,
) => RecognizedDynamicTable | undefined) => {
  const windows = new Map<Layout, Map<number, DynamicTableWindow>>();
  const requiredIndices = [0, 1, 2, 3] as const;
  const maximumStringBytes = BigInt(fileBytes);
  return (offset, layout, retainEntries) => {
    let alignments = windows.get(layout);
    if (alignments === undefined) {
      alignments = new Map();
      windows.set(layout, alignments);
    }
    const alignment = offset % layout.dyn;
    let window = alignments.get(alignment);
    if (window === undefined || offset > window.nextOffset) {
      window = {
        nextOffset: offset,
        required: [0, 0, 0, 0],
        entries: new FifoQueue<CachedDynamicEntry>(),
        stops: new FifoQueue<CachedDynamicEntry>(),
      };
      alignments.set(alignment, window);
    }
    while ((window.entries.peek()?.offset ?? Infinity) < offset)
      window.entries.shift();
    while ((window.stops.peek()?.offset ?? Infinity) < offset)
      window.stops.shift();
    const windowEnd = offset + MAX_DYNAMIC_ENTRIES * layout.dyn;
    while (window.nextOffset < windowEnd) {
      const at = window.nextOffset;
      const requiredBefore: RequiredDynamicCounts = [...window.required];
      let entry: DynamicEntry | undefined;
      let stop: CachedDynamicEntry["stop"];
      if (at + layout.dyn > bytes.length) {
        stop = "invalid";
      } else {
        const tag = tagAt(bytes, at, layout);
        if (tag === undefined) stop = "invalid";
        else if (tag === DT_NULL) {
          stop = "null";
        } else {
          const value = word(bytes, at + layout.dyn / 2, layout);
          if (
            (tag === DT_SYMENT && value !== BigInt(layout.sym)) ||
            (tag === DT_STRSZ && (value === 0n || value > maximumStringBytes))
          )
            stop = "invalid";
          else {
            entry = { tag, value };
            const index = REQUIRED_DYNAMIC_TAG_INDEX.get(tag);
            if (index !== undefined) window.required[index] += 1;
          }
        }
      }
      const cached: CachedDynamicEntry = {
        offset: at,
        entry,
        stop,
        requiredBefore,
      };
      window.entries.push(cached);
      if (stop !== undefined) window.stops.push(cached);
      window.nextOffset += layout.dyn;
    }
    const first = window.entries.peek();
    const terminal = window.stops.peek();
    if (first === undefined || terminal?.stop !== "null") return undefined;
    for (const index of requiredIndices)
      if (terminal.requiredBefore[index] - first.requiredBefore[index] !== 1)
        return undefined;
    const end = terminal.offset + layout.dyn;
    if (!retainEntries) return { end, entries: undefined };
    const entries: DynamicEntry[] = [];
    while (window.entries.peek()?.offset !== terminal.offset) {
      const cached = window.entries.shift();
      if (cached?.entry === undefined) return undefined;
      entries.push(cached.entry);
    }
    return { end, entries };
  };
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

const fileOffsetOf = (
  address: bigint,
  base: bigint,
  size: number,
): number | undefined => {
  const offset = address - base;
  return offset >= 0n && offset < BigInt(size) ? Number(offset) : undefined;
};

const zeroEntry = (bytes: Buffer, at: number, size: number): boolean => {
  for (let index = 0; index < size; index += 1)
    if (bytes[at + index] !== 0) return false;
  return true;
};

interface RawSymbol {
  readonly name: string;
  readonly nameCut: boolean;
  readonly value: bigint;
  readonly size: bigint;
  readonly type: number;
  readonly binding: number;
  readonly shndx: number;
}

const readSymbolNames = async (
  bytes: Buffer,
  strtab: number,
  strsz: number,
  requested: readonly number[],
  pause: () => Promise<void>,
): Promise<Map<number, number>> => {
  const ends = new Map<number, number>();
  const pending = [...new Set(requested)]
    .filter((offset) => {
      if (bytes[strtab + offset] === 0) {
        ends.set(offset, offset);
        return false;
      }
      return true;
    })
    .sort((left, right) => right - left);
  let query = 0;
  let end: number | undefined;
  for (
    let offset = strsz - 1;
    query < pending.length && offset >= 0;
    offset--
  ) {
    if (((strsz - 1 - offset) & 0xffff) === 0 && offset !== strsz - 1)
      await pause();
    const byte = bytes[strtab + offset]!;
    if (byte === 0) end = offset;
    else if (byte < 0x20 || byte > 0x7e) end = undefined;
    if (offset === pending[query]) {
      if (end !== undefined) ends.set(offset, end);
      query++;
    }
  }
  return ends;
};

const readSymbols = async (
  bytes: Buffer,
  symtab: number,
  count: number,
  strtab: number,
  strsz: number,
  layout: Layout,
  exact: boolean,
  pause: () => Promise<void>,
): Promise<RawSymbol[] | undefined> => {
  if (symtab + layout.sym > bytes.length) return undefined;
  if (!zeroEntry(bytes, symtab, layout.sym)) return undefined;
  const records: NonNullable<ReturnType<typeof readElfSymbolAt>>[] = [];
  for (let index = 1; index < count; index++) {
    if ((index & 0x3ff) === 0) await pause();
    const at = symtab + index * layout.sym;
    const raw =
      at + layout.sym > bytes.length || zeroEntry(bytes, at, layout.sym)
        ? null
        : readElfSymbolAt(
            bytes,
            at,
            layout.elfClass,
            layout.byteOrder === "little",
          );
    if (raw === null || raw.name_offset >= strsz) {
      if (exact) return undefined;
      break;
    }
    records.push(raw);
  }
  const ends = await readSymbolNames(
    bytes,
    strtab,
    strsz,
    records.map((raw) => raw.name_offset),
    pause,
  );
  const symbols: RawSymbol[] = [];
  for (const raw of records) {
    const end = ends.get(raw.name_offset);
    if (end === undefined) {
      if (exact) return undefined;
      break;
    }
    const length = end - raw.name_offset;
    symbols.push({
      name: bytes.toString(
        "latin1",
        strtab + raw.name_offset,
        strtab + raw.name_offset + Math.min(length, MAX_SYMBOL_NAME),
      ),
      nameCut: length > MAX_SYMBOL_NAME,
      value: raw.value,
      size: raw.size,
      type: raw.type,
      binding: raw.binding,
      shndx: raw.section_index,
    });
  }
  return symbols;
};

interface SymbolCount {
  readonly count: number;
  readonly source: "dt-hash" | "strtab-gap" | "walk";
  readonly exact: boolean;
  readonly declared?: number;
}

const symbolCount = (
  bytes: Buffer,
  entries: readonly DynamicEntry[],
  base: bigint,
  symtab: number,
  strtab: number,
  layout: Layout,
): SymbolCount => {
  const hash = entryValue(entries, DT_HASH);
  const hashOffset =
    hash === undefined ? undefined : fileOffsetOf(hash, base, bytes.length);
  if (hashOffset !== undefined && hashOffset + 8 <= bytes.length) {
    const nchain = u32(bytes, hashOffset + 4, layout);
    if (nchain > 0)
      return nchain <= MAX_DYNAMIC_SYMBOLS
        ? { count: nchain, source: "dt-hash", exact: true }
        : {
            count: MAX_DYNAMIC_SYMBOLS,
            source: "dt-hash",
            exact: true,
            declared: nchain,
          };
  }
  if (strtab > symtab) {
    const gap = Math.floor((strtab - symtab) / layout.sym);
    if (gap > 0)
      return {
        count: Math.min(gap, MAX_DYNAMIC_SYMBOLS),
        source: "strtab-gap",
        exact: false,
      };
  }
  return { count: MAX_DYNAMIC_SYMBOLS, source: "walk", exact: false };
};

const SHN_UNDEF = 0;
const SHN_ABS = 0xfff1;
const STT_TLS = 6;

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
  const { type, binding } = symbol;
  const placement =
    symbol.shndx === SHN_UNDEF
      ? { location: "undefined" as const, file_offset: null }
      : symbol.shndx === SHN_ABS
        ? { location: "absolute" as const, file_offset: null }
        : type === STT_TLS
          ? { location: "tls" as const, file_offset: null }
          : locate(symbol.value, base, fileBytes);
  return {
    name: symbol.name,
    ...(symbol.nameCut ? { name_cut: true } : {}),
    address: hexLiteral(symbol.value),
    size: hexLiteral(symbol.size),
    type: SYMBOL_TYPES[type] ?? `type_${String(type)}`,
    binding: SYMBOL_BINDINGS[binding] ?? `binding_${String(binding)}`,
    section_index: symbol.shndx,
    ...placement,
  };
};

const DT_PLTREL_RELA = 7n;
const DT_PLTREL_REL = 17n;

const readRelocations = async (
  bytes: Buffer,
  entries: readonly DynamicEntry[],
  base: bigint,
  fileBytes: number,
  symbols: readonly RawSymbol[],
  layout: Layout,
  pause: () => Promise<void>,
): Promise<{
  relocations: ElfDynamicRelocation[];
  total: number;
  beforeStart: number;
  unread: string[];
}> => {
  const relocations: ElfDynamicRelocation[] = [];
  const unread: string[] = [];
  let total = 0;
  let beforeStart = 0;
  if (entryValue(entries, DT_RELR) !== undefined)
    unread.push("relr: packed relative relocations are not decoded");
  for (const [address, , encoding] of ELF_ANDROID_PACKED_RELOCATION_TABLES)
    if (entryValue(entries, Number(address)) !== undefined)
      unread.push(
        `android_${encoding}: Android packed relocations are not decoded`,
      );
  const mips64 =
    layout.elfClass === 64 &&
    entryValue(entries, DT_MIPS_LOCAL_GOTNO) !== undefined &&
    entryValue(entries, DT_MIPS_GOTSYM) !== undefined;
  const pltrel = entryValue(entries, DT_PLTREL);
  const tables: {
    table: ElfDynamicRelocation["table"];
    address: bigint | undefined;
    size: bigint | undefined;
    sizeTag: string;
    entrySize: bigint | undefined;
    addend: boolean | undefined;
  }[] = [
    {
      table: "rela",
      address: entryValue(entries, DT_RELA),
      size: entryValue(entries, DT_RELASZ),
      sizeTag: "RELASZ",
      entrySize: entryValue(entries, DT_RELAENT),
      addend: true,
    },
    {
      table: "rel",
      address: entryValue(entries, DT_REL),
      size: entryValue(entries, DT_RELSZ),
      sizeTag: "RELSZ",
      entrySize: entryValue(entries, DT_RELENT),
      addend: false,
    },
    {
      table: "jmprel",
      address: entryValue(entries, DT_JMPREL),
      size: entryValue(entries, DT_PLTRELSZ),
      sizeTag: "PLTRELSZ",
      entrySize: undefined,
      addend:
        pltrel === DT_PLTREL_RELA
          ? true
          : pltrel === DT_PLTREL_REL
            ? false
            : undefined,
    },
  ];
  for (const { table, address, size, sizeTag, entrySize, addend } of tables) {
    if (address === undefined) continue;
    if (mips64) {
      unread.push(
        `${table}: MIPS64 n64 records pack three relocation types in r_info and are not split`,
      );
      continue;
    }
    if (size === undefined) {
      unread.push(`${table}: no DT_${sizeTag} entry`);
      continue;
    }
    if (addend === undefined) {
      unread.push(
        `${table}: DT_PLTREL is missing or names neither REL nor RELA`,
      );
      continue;
    }
    const expected = addend ? layout.rela : layout.rel;
    if (entrySize !== undefined && entrySize !== BigInt(expected)) {
      unread.push(
        `${table}: entry size ${String(entrySize)}, expected ${String(expected)}`,
      );
      continue;
    }
    const offset = address - base;
    const start =
      offset >= 0n && offset <= BigInt(fileBytes) ? Number(offset) : undefined;
    if (start === undefined || size > BigInt(fileBytes - start)) {
      unread.push(`${table}: outside the file`);
      continue;
    }
    if (start > bytes.length || size > BigInt(bytes.length - start)) {
      unread.push(table + ": outside the scanned bytes");
      continue;
    }
    const records = Number(size / BigInt(expected));
    const trailing = Number(size % BigInt(expected));
    if (trailing !== 0)
      unread.push(
        `${table}: last ${String(trailing)} byte(s) are not a whole ${String(expected)}-byte record`,
      );
    for (let index = 0; index < records; index += 1) {
      if (index !== 0 && (index & 0x3ff) === 0) await pause();
      const entry = readElfRelocationEntryAt(
        bytes,
        start + index * expected,
        layout.elfClass,
        layout.byteOrder === "little",
        addend ? "rela" : "rel",
      );
      if (entry === null) break;
      total += 1;
      const location = locate(entry.offset, base, fileBytes).location;
      if (location === "before-start") beforeStart += 1;
      if (relocations.length === MAX_RETAINED_DYNAMIC_RELOCATIONS) continue;
      const { symbolIndex } = entry;
      relocations.push({
        table,
        address: hexLiteral(entry.offset),
        type: entry.type,
        symbol:
          symbolIndex === 0 ? null : (symbols[symbolIndex - 1]?.name ?? null),
        symbol_index: symbolIndex,
        addend: "addend" in entry ? signedHex(entry.addend) : null,
        location,
      });
    }
  }
  return { relocations, total, beforeStart, unread };
};

const countWordsEqualTo = async (
  bytes: Buffer,
  addresses: ReadonlySet<bigint>,
  layout: Layout,
  pause: () => Promise<void>,
): Promise<Map<bigint, number>> => {
  const counts = new Map<bigint, number>();
  if (addresses.size === 0) return counts;
  const width = layout.elfClass / 8;
  for (let at = 0; at + width <= bytes.length; at += width) {
    if (at !== 0 && (at & 0xfffff) === 0) await pause();
    const value = word(bytes, at, layout);
    if (addresses.has(value)) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
};

const loadBaseCandidates = async (
  bytes: Buffer,
  fileBytes: number,
  tableOffset: number,
  entries: readonly DynamicEntry[],
  layout: Layout,
  pause: () => Promise<void>,
): Promise<{
  candidates: ElfDynamicLoadBaseCandidate[];
  omitted: number | null;
}> => {
  const symtabAddress = entryValue(entries, DT_SYMTAB)!;
  const strtabAddress = entryValue(entries, DT_STRTAB)!;
  const strsz = Number(entryValue(entries, DT_STRSZ)!);
  const deltaBig = strtabAddress - symtabAddress;
  if (deltaBig <= -BigInt(bytes.length) || deltaBig >= BigInt(bytes.length))
    return { candidates: [], omitted: 0 };
  const delta = Number(deltaBig);
  const first = Math.max(0, -delta);
  const last = Math.min(
    bytes.length - 2 * layout.sym,
    bytes.length - strsz - delta,
  );
  const decoded: {
    base: bigint;
    symbols: RawSymbol[];
    count: SymbolCount;
  }[] = [];
  let undecoded = 0;
  let attempts = 0;
  for (let symtab = first; symtab <= last; symtab += 1) {
    if (symtab !== first && ((symtab - first) & 0xffff) === 0) await pause();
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
    if (attempts === MAX_DECODED_PLACEMENTS) {
      undecoded += 1;
      continue;
    }
    attempts += 1;
    const count = symbolCount(bytes, entries, base, symtab, strtab, layout);
    const symbols = await readSymbols(
      bytes,
      symtab,
      count.count,
      strtab,
      strsz,
      layout,
      count.exact,
      pause,
    );
    if (symbols === undefined || !symbols.some((symbol) => symbol.name !== ""))
      continue;
    decoded.push({ base, symbols, count });
  }
  const references = await countWordsEqualTo(
    bytes,
    new Set(decoded.map(({ base }) => base + BigInt(tableOffset))),
    layout,
    pause,
  );
  const found: ElfDynamicLoadBaseCandidate[] = [];
  for (const { base, symbols, count } of decoded)
    found.push(
      await describeCandidate(
        fileBytes,
        tableOffset,
        entries,
        layout,
        base,
        symbols,
        count,
        references.get(base + BigInt(tableOffset)) ?? 0,
        bytes,
        pause,
      ),
    );

  found.sort(
    (left, right) =>
      right.checks.filter((check) => check.passed).length -
        left.checks.filter((check) => check.passed).length ||
      (BigInt(left.base_address) < BigInt(right.base_address) ? -1 : 1),
  );
  const bounded = boundedList(found, MAX_DYNAMIC_BASE_CANDIDATES);
  return {
    candidates: [...bounded.items],
    omitted: undecoded === 0 ? bounded.omitted : null,
  };
};

const describeCandidate = async (
  fileBytes: number,
  tableOffset: number,
  entries: readonly DynamicEntry[],
  layout: Layout,
  base: bigint,
  symbols: readonly RawSymbol[],
  count: SymbolCount,
  references: number,
  bytes: Buffer,
  pause: () => Promise<void>,
): Promise<ElfDynamicLoadBaseCandidate> => {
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
  const { relocations, total, beforeStart, unread } = await readRelocations(
    bytes,
    entries,
    base,
    fileBytes,
    symbols,
    layout,
    pause,
  );
  const checks: ElfDynamicLoadBaseCandidate["checks"] = [
    {
      check: "symbol-names-resolve",
      passed: true,
      detail: `${String(symbols.length)} dynamic symbol(s) name NUL-terminated printable strings inside the string table; count from ${count.source}.${
        count.declared !== undefined
          ? ` DT_HASH declares ${String(count.declared)} entries; reading stopped at ${String(MAX_DYNAMIC_SYMBOLS)}.`
          : !count.exact && symbols.length === count.count - 1
            ? ` Reading stopped at ${String(count.count)} entries; more may follow.`
            : ""
      }`,
    },
    {
      check: "pointers-in-file",
      passed: outside.length === 0,
      detail:
        outside.length === 0
          ? `All ${String(pointers.length)} address-valued dynamic entries fall inside the file.`
          : `Outside the file: ${outside.map((entry) => `${TAG_NAMES[entry.tag] ?? String(entry.tag)}=${hexLiteral(entry.value)}`).join(", ")}.`,
    },
    {
      check: "dynamic-address-referenced",
      passed: references > 0,
      detail:
        references > 0
          ? `${String(references)} aligned word(s) hold the table's own address ${hexLiteral(dynamicAddress)}, as a GOT _DYNAMIC slot does.`
          : `No aligned word holds the table's own address ${hexLiteral(dynamicAddress)}.`,
    },
  ];
  if (dynamicSymbol !== undefined)
    checks.push({
      check: "dynamic-symbol",
      passed: dynamicSymbol.value === dynamicAddress,
      detail: `Dynamic symbol _DYNAMIC is ${hexLiteral(dynamicSymbol.value)}; the table is at ${hexLiteral(dynamicAddress)}.`,
    });
  if (total > 0)
    checks.push({
      check: "relocations-not-before-start",
      passed: beforeStart === 0,
      detail: `${String(total - beforeStart)} of ${String(total)} relocation target(s) are at or after the base address.`,
    });
  const unreadSymbols =
    count.declared === undefined ? 0 : count.declared - count.count;
  const retainedSymbols = boundedList(
    symbols,
    MAX_RETAINED_DYNAMIC_SYMBOLS,
    unreadSymbols,
  );
  const projected = retainedSymbols.items.map((symbol) =>
    projectSymbol(symbol, base, fileBytes),
  );
  return {
    base_address: hexLiteral(base),
    dynamic_address: hexLiteral(dynamicAddress),
    checks,
    symbols: {
      total: symbols.length + unreadSymbols,
      omitted: retainedSymbols.omitted,
      items: projected,
    },
    relocations: {
      total,
      omitted: total - relocations.length,
      unread_tables: unread,
      items: relocations,
    },
  };
};

const tagTopByte = (byte: number): boolean =>
  byte === 0 || (byte >= 0x60 && byte <= 0x7f);

const mayStartTable = (bytes: Buffer, offset: number): boolean => {
  const little = tagTopByte(bytes[offset + 3]!);
  const big = tagTopByte(bytes[offset]!);
  if (!little && !big) return false;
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

export const scanElfDynamicTables = async (
  bytes: Buffer,
  fileBytes: number,
  checkActive?: () => void,
): Promise<ElfDynamicScanResult> => {
  checkActive?.();
  const pause = async () => {
    checkActive?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    checkActive?.();
  };
  const tables: ElfDynamicTable[] = [];
  let total = 0;
  const layouts = layoutsOf(bytes);
  const readDynamicTable = createDynamicTableRecognizer(bytes, fileBytes);
  let offset = 0;
  let nextPauseAt = 0x10000;
  while (offset + 8 <= bytes.length) {
    if (offset >= nextPauseAt) {
      await pause();
      nextPauseAt = offset + 0x10000;
    }
    if (!mayStartTable(bytes, offset)) {
      offset += 4;
      continue;
    }
    let matched: { layout: Layout; table: RecognizedDynamicTable } | undefined;
    for (const layout of layouts) {
      const table = readDynamicTable(
        offset,
        layout,
        tables.length < MAX_RETAINED_DYNAMIC_TABLES,
      );
      if (table !== undefined) {
        matched = { layout, table };
        break;
      }
    }
    if (matched === undefined) {
      offset += 4;
      continue;
    }
    const {
      layout,
      table: { entries, end },
    } = matched;
    total += 1;
    if (entries === undefined) {
      offset = end;
      continue;
    }
    const bases = await loadBaseCandidates(
      bytes,
      fileBytes,
      offset,
      entries,
      layout,
      pause,
    );
    tables.push({
      file_offset: offset,
      end,
      elf_class: layout.elfClass,
      byte_order: layout.byteOrder,
      entries: entries.map((entry) => ({
        tag: TAG_NAMES[entry.tag] ?? hexLiteral(BigInt(entry.tag)),
        value: hexLiteral(entry.value),
      })),
      load_base_candidates: bases.candidates,
      omitted_load_base_candidates: bases.omitted,
    });
    offset = end;
  }
  return {
    examined_bytes: bytes.length,
    total,
    omitted: total - tables.length,
    items: tables,
  };
};
