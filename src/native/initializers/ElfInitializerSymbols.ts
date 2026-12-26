import { compareBigInt } from "../../domain/compareBigInt.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import { readInitializerWord } from "./initializerWord.js";
import { setImmediate as immediate } from "node:timers/promises";
import { assertArtifactReadActive } from "../../resources/index.js";
import {
  ELF_RELOCATION_TRUNCATED_MESSAGE,
  readElfRelocationEntryAt,
} from "../../domain/elfRelocation.js";
import {
  ELF_SYMBOL_TRUNCATED_MESSAGE,
  elfSymbolSize,
  readElfSymbolAt,
} from "../../domain/elfSymbol.js";
import {
  ELF_SHN_XINDEX,
  ElfSymbolSectionIndexTables,
  readElfSymbolSectionReference,
  type ElfSymbolSection,
} from "../../domain/elfSymbolSectionIndex.js";
import {
  elfStringTableText,
  observeElfStringTableEntry,
} from "../../domain/elfStringTable.js";
import { MAX_NATIVE_INITIALIZER_NAME_BYTES } from "../../domain/native/nativeInitializers.js";
import type { NativeInitializerResolution } from "../../domain/native/nativeInitializers.js";
import {
  elfAbsoluteRelocationType,
  elfCopyRelocationType,
  elfPlatformAbsoluteRelocationType,
  elfRelativeRelocationType,
  elfSectionRelocationExtent,
} from "../../domain/native/elfPointerRelocations.js";
import type { NativeSection } from "../../domain/native/nativeSectionDirectory.js";
import type { InitializerNotes } from "./initializerNotes.js";
import {
  withheldInitializerSymbolName,
  type InitializerSymbolName,
} from "./initializerReport.js";

export interface ElfInitializerSymbol {
  readonly name: InitializerSymbolName | null;
  readonly value: bigint;
  readonly section: ElfSymbolSection | null;
  readonly type: number;
  readonly size: bigint;
}

export interface ElfSymbolIndex {
  readonly defined: ReadonlyMap<bigint, InitializerSymbolName>;
  readonly definedInSection: ReadonlyMap<string, InitializerSymbolName>;
  readonly tables: ReadonlyMap<number, readonly ElfInitializerSymbol[]>;
  readonly incomplete: boolean;
}

export interface SlotRelocation {
  readonly method: NativeInitializerResolution;
  readonly value: bigint | null;
  readonly importName: InitializerSymbolName | null;
  readonly definedName: InitializerSymbolName | null;
  readonly sectionIndex?: number;
}

const STT_FUNC = 2;
const STT_SECTION = 3;
const STT_FILE = 4;
const STT_TLS = 6;
const STT_GNU_IFUNC = 10;

export const sectionSymbolKey = (section: number, value: bigint): string =>
  `${String(section)}:${value.toString(16)}`;

const SYMBOL_SCAN = 65536;
const SECTION_RELOCATION_RECORD_SCAN = 1_048_576;

interface ImageFacts {
  readonly bits: 32 | 64;
  readonly little: boolean;
  readonly machine: number;
  readonly bytes: Buffer;
}

const wordOf = (bits: 32 | 64): number => bits / 8;

const stringAt = (
  table: Buffer | null,
  offset: number,
  notes: InitializerNotes,
): {
  readonly name: InitializerSymbolName | null;
  readonly missing: boolean;
} => {
  if (offset === 0) return { name: null, missing: false };
  if (table === null) {
    notes.tally("unreadable-symbol-name");
    return { name: null, missing: true };
  }
  const observed = observeElfStringTableEntry(
    table,
    offset,
    MAX_NATIVE_INITIALIZER_NAME_BYTES + 1,
  );
  if (observed.state === "truncated") {
    if (table.at(-1) === 0) {
      notes.tally("long-symbol-name");
      return { name: withheldInitializerSymbolName, missing: false };
    }
    notes.tally("unverified-symbol-terminator");
    return { name: null, missing: true };
  }
  if (observed.state === "outside") {
    notes.tally("unreadable-symbol-name");
    return { name: null, missing: true };
  }
  const text = elfStringTableText(observed);
  if (
    text === null ||
    text.length === 0 ||
    text.length > MAX_NATIVE_INITIALIZER_NAME_BYTES
  )
    return { name: null, missing: false };
  return { name: text, missing: false };
};

const stringTableBytes = (
  bytes: Buffer,
  section: NativeSection | undefined,
): Buffer | null => {
  if (
    section === undefined ||
    section.type !== 3 ||
    !section.file_backed ||
    section.compressed
  )
    return null;
  const offset = Number(section.offset);
  const size = Number(section.size);
  if (offset < 0 || size < 0 || offset > bytes.length - size) return null;
  return bytes.subarray(offset, offset + size);
};

const readTable = (
  facts: ImageFacts,
  sections: readonly NativeSection[],
  section: NativeSection,
  budget: number,
  notes: InitializerNotes,
  extendedTables: ElfSymbolSectionIndexTables<NativeSection>,
): {
  readonly symbols: ElfInitializerSymbol[];
  readonly truncated: boolean;
  readonly incomplete: boolean;
} => {
  const width = elfSymbolSize(facts.bits);
  const strings = stringTableBytes(facts.bytes, sections[section.link]);
  const compressedStrings = sections[section.link]?.compressed === true;
  if (compressedStrings)
    notes.add(
      "A symbol string table is compressed; its names were not decoded.",
    );
  else if (strings === null)
    notes.add(
      "A symbol table does not link a readable SHT_STRTAB section; its names were not decoded.",
    );
  const start = Number(section.offset);
  const declared = section.size / BigInt(width);
  const count = Number(declared < BigInt(budget) ? declared : BigInt(budget));
  const truncated = declared > BigInt(budget);
  if (truncated)
    notes.add(
      `Symbol table scanning stopped at ${String(SYMBOL_SCAN)} symbols across all symbol tables. Later names may be missing.`,
    );
  const symbols: ElfInitializerSymbol[] = [];
  let nameMissing = false;
  let sectionMissing = false;
  let extendedBytes: Buffer | null | undefined;
  for (let index = 0; index < count; index += 1) {
    const at = start + index * width;
    const parsed = readElfSymbolAt(facts.bytes, at, facts.bits, facts.little);
    if (parsed === null) {
      notes.add(ELF_SYMBOL_TRUNCATED_MESSAGE);
      break;
    }
    const named = stringAt(strings, parsed.name_offset, notes);
    nameMissing ||= named.missing;
    const rawSection = parsed.section_index;
    if (rawSection === ELF_SHN_XINDEX) {
      if (extendedBytes === undefined) {
        const companion = extendedTables.tableFor(section.index, declared);
        if (companion.ok) {
          const { offset, size } = companion.value;
          extendedBytes = facts.bytes.subarray(
            Number(offset),
            Number(offset + size),
          );
        } else {
          notes.add(
            `ELF ${companion.error.message}; affected symbol sections are unknown.`,
          );
          extendedBytes = null;
        }
      }
    }
    const resolved = readElfSymbolSectionReference(
      rawSection,
      index,
      sections.length,
      facts.little,
      extendedBytes ?? undefined,
    );
    if (!resolved.ok)
      notes.add(
        `ELF ${resolved.error.message}; affected symbol sections are unknown.`,
      );
    sectionMissing ||= !resolved.ok;
    symbols.push({
      name: named.name,
      value: parsed.value,
      section: resolved.ok ? resolved.value : null,
      type: parsed.type,
      size: parsed.size,
    });
  }
  return {
    symbols,
    truncated,
    incomplete: nameMissing || sectionMissing || strings === null,
  };
};

export const loadElfSymbolIndex = (
  facts: ImageFacts,
  sections: readonly NativeSection[],
  notes: InitializerNotes,
): ElfSymbolIndex => {
  const tables = new Map<number, readonly ElfInitializerSymbol[]>();
  const extendedTables = new ElfSymbolSectionIndexTables(sections);
  const defined = new Map<bigint, InitializerSymbolName>();
  const definedFunc = new Set<bigint>();
  const definedInSection = new Map<string, InitializerSymbolName>();
  const inSectionFunc = new Set<string>();
  let truncated = false;
  const rank = <K>(
    map: Map<K, InitializerSymbolName>,
    funcs: Set<K>,
    key: K,
    name: InitializerSymbolName,
    func: boolean,
  ): void => {
    const previous = map.get(key);
    if (
      previous === undefined ||
      (typeof name === "string" &&
        (previous === withheldInitializerSymbolName ||
          (!funcs.has(key) && func)))
    ) {
      map.set(key, name);
      if (func) funcs.add(key);
      else funcs.delete(key);
    }
  };
  const consider = (symbol: ElfInitializerSymbol): void => {
    if (
      symbol.section === null ||
      symbol.name === null ||
      (symbol.section.kind !== "section" && symbol.section.kind !== "absolute")
    )
      return;
    if (
      symbol.type === STT_SECTION ||
      symbol.type === STT_FILE ||
      symbol.type === STT_TLS
    )
      return;
    const func = symbol.type === STT_FUNC;
    rank(defined, definedFunc, symbol.value, symbol.name, func);
    if (symbol.section.kind === "section")
      rank(
        definedInSection,
        inSectionFunc,
        sectionSymbolKey(symbol.section.index, symbol.value),
        symbol.name,
        func,
      );
  };
  let budget = SYMBOL_SCAN;
  let unreadable = false;
  sections.forEach((section, index) => {
    if (truncated) return;
    if (section.type !== 2 && section.type !== 11) return;
    if (section.compressed) {
      notes.add("A symbol table is compressed; its symbols were not decoded.");
      unreadable = true;
      return;
    }
    const width = BigInt(elfSymbolSize(facts.bits));
    if (section.entry_size !== 0n && section.entry_size !== width) {
      notes.add(
        "A symbol table has an unexpected entry size; its symbols were not decoded.",
      );
      unreadable = true;
      return;
    }
    if (!section.file_backed || section.size % width !== 0n) {
      notes.add(
        "A symbol table is not stored in the file or its size is not a whole number of entries, so its names were not read.",
      );
      unreadable = true;
      return;
    }
    const table = readTable(
      facts,
      sections,
      section,
      budget,
      notes,
      extendedTables,
    );
    budget -= table.symbols.length;
    tables.set(index, table.symbols);
    truncated ||= table.truncated;
    unreadable ||= table.incomplete;
    for (const symbol of table.symbols) consider(symbol);
  });
  return {
    defined,
    definedInSection,
    tables,
    incomplete: truncated || unreadable,
  };
};

const unresolved = (): SlotRelocation => ({
  method: "unresolved",
  value: null,
  importName: null,
  definedName: null,
});

const addendOf = (
  entry: { readonly addend?: bigint },
  inplace: bigint | null,
): bigint | null => (typeof entry.addend === "bigint" ? entry.addend : inplace);

export const relocationFromEntry = (
  facts: ImageFacts,
  entry: {
    readonly type: number;
    readonly symbolIndex: number;
    readonly addend?: bigint;
  },
  symbols: readonly ElfInitializerSymbol[] | undefined,
  inplace: bigint | null,
): SlotRelocation => {
  const relative = elfRelativeRelocationType(facts.machine, facts.bits);
  const absolute = elfAbsoluteRelocationType(facts.machine, facts.bits);
  const platformAbsolute = elfPlatformAbsoluteRelocationType(
    facts.machine,
    facts.bits,
  );
  if (entry.type === relative && entry.symbolIndex === 0) {
    const addend = addendOf(entry, inplace);
    if (addend === null) return unresolved();
    return {
      method: "relative_addend",
      value: BigInt.asUintN(facts.bits, addend),
      importName: null,
      definedName: null,
    };
  }
  if (entry.symbolIndex === 0 || symbols === undefined) return unresolved();
  const symbol = symbols[entry.symbolIndex];
  if (symbol === undefined || symbol.section === null) return unresolved();
  if (symbol.section.kind === "undefined")
    return {
      method: "unresolved_import",
      value: null,
      importName: symbol.name,
      definedName: null,
    };
  if (
    (symbol.section.kind !== "section" && symbol.section.kind !== "absolute") ||
    (entry.type !== absolute && entry.type !== platformAbsolute) ||
    symbol.type === STT_TLS ||
    symbol.type === STT_GNU_IFUNC
  )
    return unresolved();
  const addend = addendOf(entry, inplace);
  if (addend === null) return unresolved();
  return {
    method: "symbol_addend",
    value: BigInt.asUintN(facts.bits, symbol.value + addend),
    importName: null,
    definedName:
      symbol.type === STT_SECTION || symbol.type === STT_FILE || addend !== 0n
        ? null
        : symbol.name,
    ...(symbol.section.kind === "section"
      ? { sectionIndex: symbol.section.index }
      : {}),
  };
};

export interface ElfInitializerSlot {
  readonly va: bigint;
  readonly sectionIndex: number | null;
}

export const elfInitializerSlotKey = (
  slot: ElfInitializerSlot,
  relocatable: boolean,
): string =>
  relocatable
    ? sectionSymbolKey(slot.sectionIndex ?? -1, slot.va)
    : slot.va.toString(16);

interface SectionRelocInput extends ImageFacts {
  readonly sections: readonly NativeSection[];
  readonly relocatable: boolean;
  readonly wanted: readonly ElfInitializerSlot[];
  readonly tables: ReadonlyMap<number, readonly ElfInitializerSymbol[]>;
  readonly notes: InitializerNotes;
  readonly fileOffset: (address: bigint, width: number) => number | null;
  readonly signal?: AbortSignal | undefined;
}

const encodingOf = (type: number): "rel" | "rela" | null =>
  type === 4 ? "rela" : type === 9 ? "rel" : null;

const recordTarget = (
  input: SectionRelocInput,
  target: NativeSection | undefined,
  offset: bigint,
  width: number,
): number | null => {
  if (!input.relocatable) return input.fileOffset(offset, width);
  if (target === undefined || !target.file_backed) return null;
  if (offset < 0n || offset + BigInt(width) > target.size) return null;
  return Number(target.offset + offset);
};

const firstOverlap = (
  wanted: readonly ElfInitializerSlot[],
  at: bigint,
  word: number,
): number => {
  let low = 0;
  let high = wanted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((wanted[mid]?.va ?? at) <= at - BigInt(word)) low = mid + 1;
    else high = mid;
  }
  return low;
};

const SECTION_RELOCATION_OVERRUN =
  "A section relocation extends beyond its target mapping; affected slots are unresolved.";

const sectionWriteSpan = (
  input: SectionRelocInput,
  skip: (section: NativeSection) => void,
) => {
  const extentOf = elfSectionRelocationExtent(input.machine, input.bits);
  const copy = elfCopyRelocationType(input.machine, input.bits);
  let copyAllowance = input.bytes.length;
  return (
    section: NativeSection,
    target: NativeSection | undefined,
    symbols: readonly ElfInitializerSymbol[] | undefined,
    entry: NonNullable<ReturnType<typeof readElfRelocationEntryAt>>,
  ): number | undefined => {
    if (!input.relocatable && entry.type === copy) {
      const size =
        entry.symbolIndex === 0
          ? undefined
          : symbols?.[entry.symbolIndex]?.size;
      if (size !== undefined && size <= BigInt(copyAllowance)) {
        copyAllowance -= Number(size);
        return Number(size);
      }
      input.notes.add(
        size === undefined
          ? "A section COPY relocation's write size is not established; slots without a relocation are unresolved."
          : "Section COPY relocation sizes exceed the file byte count allowance; slots without a relocation are unresolved.",
      );
      skip(section);
      return undefined;
    }
    const extent = extentOf(entry);
    if (typeof extent !== "object") return extent;
    const { padding } = extent;
    if (padding === undefined || padding < 0n) {
      skip(section);
      input.notes.add(
        "A RISC-V alignment relocation lacks a nonnegative padding length.",
      );
    } else if (
      padding > 0n &&
      (padding > BigInt(input.bytes.length) ||
        recordTarget(input, target, entry.offset, Number(padding)) === null)
    ) {
      skip(section);
      input.notes.add(SECTION_RELOCATION_OVERRUN);
    }
    return 0;
  };
};

export interface SectionRelocationScan {
  readonly found: ReadonlyMap<string, SlotRelocation>;
  readonly clobbered: ReadonlySet<string>;
  readonly complete: boolean;
  readonly platformAbsoluteApplied: boolean;
}

const SHF_ALLOC = 2n;

const applicable = (
  input: SectionRelocInput,
  section: NativeSection,
): "rel" | "rela" | null => {
  const encoding = encodingOf(section.type);
  if (encoding === null) return null;
  if (!input.relocatable && (section.flags & SHF_ALLOC) === 0n) return null;
  return encoding;
};

const storesCompressedData = (section: NativeSection): boolean =>
  section.compressed || section.name?.startsWith(".zdebug_") === true;

export const sectionRelocations = async (
  input: SectionRelocInput,
): Promise<SectionRelocationScan> => {
  const found = new Map<string, SlotRelocation>();
  const clobbered = new Set<string>();
  if (input.wanted.length === 0)
    return {
      found,
      clobbered,
      complete: true,
      platformAbsoluteApplied: false,
    };
  const bySection = new Map<number | null, Map<bigint, ElfInitializerSlot>>();
  for (const slot of input.wanted) {
    const key = input.relocatable ? slot.sectionIndex : null;
    const slots = bySection.get(key) ?? new Map<bigint, ElfInitializerSlot>();
    slots.set(slot.va, slot);
    bySection.set(key, slots);
  }
  const sorted = new Map(
    [...bySection].map(([section, slots]) => [
      section,
      [...slots.values()].sort((left, right) =>
        compareBigInt(left.va, right.va),
      ),
    ]),
  );
  const wantedBy = (section: NativeSection): readonly ElfInitializerSlot[] =>
    sorted.get(input.relocatable ? section.info : null) ?? [];
  const targetSection = (section: NativeSection): NativeSection | undefined => {
    if (!input.relocatable || section.info === 0) return undefined;
    const target = input.sections[section.info];
    return target?.type === 0 ? undefined : target;
  };
  const word = wordOf(input.bits);
  const wordBigInt = BigInt(word);
  const reader = new BinaryReader(input.bytes, input.little, "elf");
  let complete = true;
  const skip = (section: NativeSection): boolean => {
    if (
      (input.relocatable && targetSection(section) === undefined) ||
      wantedBy(section).length > 0
    ) {
      complete = false;
      return true;
    }
    return false;
  };
  let budget = SECTION_RELOCATION_RECORD_SCAN;
  const writeSpan = sectionWriteSpan(input, skip);
  const platformAbsolute = elfPlatformAbsoluteRelocationType(
    input.machine,
    input.bits,
  );
  const platformAbsoluteKeys = new Set<string>();
  const undecoded = new Set<string>();
  for (const [position, section] of input.sections.entries()) {
    const encoding = applicable(input, section);
    if (encoding === null) continue;
    if (input.machine === 8 && input.bits === 64 && section.size > 0n) {
      if (skip(section))
        input.notes.add(
          "MIPS64 section relocation records use an unsupported compound encoding; affected initializer values are unresolved.",
        );
      continue;
    }
    if (!section.file_backed || section.compressed) {
      if (section.compressed)
        input.notes.add(
          "A relocation section is compressed; its records were not decoded.",
        );
      skip(section);
      continue;
    }
    const width = encoding === "rela" ? word * 3 : word * 2;
    const entsize =
      section.entry_size === 0n ? BigInt(width) : section.entry_size;
    if (entsize !== BigInt(width) || section.size % entsize !== 0n) {
      input.notes.tally("relocation-entry-size");
      skip(section);
      continue;
    }
    const symbols = input.tables.get(section.link);
    const target = targetSection(section);
    const wanted = wantedBy(section);
    const minWantedVa = wanted[0]?.va;
    const maxWantedEnd =
      wanted.length === 0
        ? undefined
        : wanted[wanted.length - 1]!.va + wordBigInt;
    if (input.relocatable && target === undefined) {
      input.notes.add(
        "A relocation section names a target section that does not exist, so its records were not applied.",
      );
      skip(section);
      continue;
    }
    if (target !== undefined && storesCompressedData(target)) {
      skip(section);
      continue;
    }
    const start = Number(section.offset);
    const declared = section.size / entsize;
    const count = Number(declared < BigInt(budget) ? declared : BigInt(budget));
    budget -= count;
    const stopped = declared > BigInt(count);
    if (stopped)
      input.notes.add(
        `Section relocation scanning stopped at ${String(SECTION_RELOCATION_RECORD_SCAN)} records across all relocation sections. Later records were not applied.`,
      );
    for (let index = 0; index < count; index += 1) {
      if (index % 4096 === 0) {
        await immediate();
        assertArtifactReadActive(input.signal);
      }
      const at = start + index * width;
      const parsed = readElfRelocationEntryAt(
        input.bytes,
        at,
        input.bits,
        input.little,
        encoding,
      );
      if (parsed === null) {
        input.notes.add(ELF_RELOCATION_TRUNCATED_MESSAGE);
        skip(section);
        break;
      }
      const extent = writeSpan(section, target, symbols, parsed);
      const span = extent ?? word;
      if (span === 0) continue;
      const spanBigInt = span === word ? wordBigInt : BigInt(span);
      const written = parsed.offset + (target?.address ?? 0n);
      if (recordTarget(input, target, parsed.offset, 1) === null) {
        const reached = wanted[firstOverlap(wanted, written, word)];
        if (
          input.relocatable ||
          extent === undefined ||
          (reached !== undefined && reached.va < written + spanBigInt)
        )
          skip(section);
        continue;
      }
      const writtenFileOffset = recordTarget(
        input,
        target,
        parsed.offset,
        span,
      );
      const fullWrite = writtenFileOffset !== null;
      if (!fullWrite) {
        complete = false;
        input.notes.add(SECTION_RELOCATION_OVERRUN);
      }
      if (
        minWantedVa === undefined ||
        maxWantedEnd === undefined ||
        written >= maxWantedEnd ||
        written + spanBigInt <= minWantedVa
      )
        continue;
      for (
        let next = firstOverlap(wanted, written, word);
        next < wanted.length;
        next += 1
      ) {
        const slot = wanted[next];
        if (slot === undefined || slot.va >= written + spanBigInt) break;
        const key = elfInitializerSlotKey(slot, input.relocatable);
        if (clobbered.has(key)) continue;
        if (
          fullWrite &&
          slot.va === written &&
          span === word &&
          !found.has(key)
        ) {
          if (extent === undefined) undecoded.add(key);
          const inplace =
            encoding === "rel"
              ? readInitializerWord(reader, writtenFileOffset, input.bits)
              : null;
          const applied = relocationFromEntry(input, parsed, symbols, inplace);
          found.set(key, applied);
          if (
            parsed.type === platformAbsolute &&
            applied.method === "symbol_addend"
          )
            platformAbsoluteKeys.add(key);
          continue;
        }
        found.delete(key);
        platformAbsoluteKeys.delete(key);
        clobbered.add(key);
        undecoded.delete(key);
      }
    }
    if (stopped) {
      for (const later of input.sections.slice(position))
        if (applicable(input, later) !== null) skip(later);
      break;
    }
  }
  if (undecoded.size > 0)
    input.notes.add(
      `${String(undecoded.size)} initializer slot(s) have section relocations of a kind this reader does not decode.`,
    );
  if (clobbered.size > 0)
    input.notes.add(
      `${String(clobbered.size)} initializer slot(s) are partly overwritten or relocated more than once by section relocations and are listed as unresolved.`,
    );
  return {
    found,
    clobbered,
    complete,
    platformAbsoluteApplied: platformAbsoluteKeys.size > 0,
  };
};
