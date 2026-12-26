import { readUint32At, readUint64At } from "../../domain/binaryContainer.js";
import { readElfRelocationEntryAt } from "../../domain/elfRelocation.js";
import { elfSymbolSize, readElfSymbolAt } from "../../domain/elfSymbol.js";
import {
  ElfSymbolSectionIndexTables,
  readElfSymbolSectionReference,
} from "../../domain/elfSymbolSectionIndex.js";
import type { DwarfSectionRole } from "../../domain/native/dwarfUnits.js";
import { elfAbsoluteDataRelocationWidths } from "../../domain/native/elfDataRelocations.js";
import type {
  NativeSection,
  NativeSectionDirectory,
} from "../../domain/native/nativeSectionDirectory.js";

const SHT_SYMTAB = 2;
const SHT_RELA = 4;
const SHT_REL = 9;
const ELF_RELOCATION_TYPES = new Set([SHT_RELA, SHT_REL, 20, 0x40000014]);
const RECORDS_PER_PAUSE = 65_536;
const SORTED_RECORDS_PER_PAUSE = 8_192;
const WIDEST_RECORD = 8;

export type RelocatedDwarfSection = Extract<
  DwarfSectionRole,
  ".debug_info" | ".debug_str_offsets"
>;
const RELOCATED_SECTIONS: readonly RelocatedDwarfSection[] = [
  ".debug_info",
  ".debug_str_offsets",
];

export type DwarfRelocationTarget = DwarfSectionRole | ".debug_line";

export interface DwarfFieldReference {
  readonly section: RelocatedDwarfSection;
  readonly offset: number;
  readonly width: number;
  readonly stored: bigint;
  readonly target: DwarfRelocationTarget;
}

export type DwarfFieldRelocator = (field: DwarfFieldReference) => bigint | null;

interface RelocationTable {
  readonly bytes: Buffer;
  readonly encoding: "rel" | "rela";
  readonly entrySize: number;
  readonly count: number;
  readonly order: Uint32Array | null;
  readonly symbols: Buffer;
  readonly extended: Buffer | undefined;
}

interface ElfDebugRelocationInput {
  readonly directory: NativeSectionDirectory;
  readonly machine: number;
  readonly fileBytes: number;
  readonly chosen: ReadonlyMap<DwarfSectionRole, number>;
  readonly normalizeName: (name: string) => string;
  readonly read: (offset: number, size: number) => Promise<Buffer>;
  readonly pause: () => Promise<void>;
}

export interface ElfDebugRelocations {
  readonly relocate: DwarfFieldRelocator;
  readonly unapplied: readonly string[];
}

export const loadElfDebugRelocations = async (
  input: ElfDebugRelocationInput,
): Promise<ElfDebugRelocations> => {
  const { bits, little, sections } = input.directory;
  const widths = elfAbsoluteDataRelocationWidths(input.machine, bits);
  const extendedTables = new ElfSymbolSectionIndexTables(sections);
  const tables = new Map<RelocatedDwarfSection, RelocationTable[]>();
  const undecoded = new Set<RelocatedDwarfSection>();
  const unapplied = new Set<string>();
  const readSection = async (
    section: NativeSection | undefined,
    entrySize: number,
  ): Promise<Buffer | null> => {
    if (
      section === undefined ||
      !section.file_backed ||
      section.compressed ||
      section.entry_size !== BigInt(entrySize) ||
      section.size % BigInt(entrySize) !== 0n ||
      section.offset + section.size > BigInt(input.fileBytes)
    )
      return null;
    return input.read(Number(section.offset), Number(section.size));
  };
  const loadTable = async (
    section: NativeSection,
  ): Promise<RelocationTable | null> => {
    if (
      widths === undefined ||
      (section.type !== SHT_RELA && section.type !== SHT_REL)
    )
      return null;
    const symbolTable = sections[section.link];
    if (symbolTable?.type !== SHT_SYMTAB) return null;
    const encoding = section.type === SHT_RELA ? "rela" : "rel";
    const entrySize = (bits / 8) * (encoding === "rela" ? 3 : 2);
    const bytes = await readSection(section, entrySize);
    const symbols = await readSection(symbolTable, elfSymbolSize(bits));
    if (bytes === null || symbols === null) return null;
    const companion = extendedTables.tableFor(
      symbolTable.index,
      symbolTable.size / BigInt(elfSymbolSize(bits)),
    );
    const extended = companion.ok
      ? await readSection(companion.value, 4)
      : null;
    const count = bytes.length / entrySize;
    return {
      bytes,
      encoding,
      entrySize,
      count,
      order: await recordOrder(bytes, entrySize, bits, little, input.pause),
      symbols,
      extended: extended ?? undefined,
    };
  };

  for (const role of RELOCATED_SECTIONS) {
    const target = input.chosen.get(role);
    if (target === undefined) continue;
    const loaded: RelocationTable[] = [];
    for (const section of sections) {
      if (section.info !== target || !ELF_RELOCATION_TYPES.has(section.type))
        continue;
      const table = await loadTable(section);
      if (table === null) {
        undecoded.add(role);
        unapplied.add(section.name ?? `section ${String(section.index)}`);
      } else loaded.push(table);
    }
    tables.set(role, loaded);
  }

  const pointsInto = (
    index: number,
    target: DwarfRelocationTarget,
  ): boolean => {
    const chosen =
      target === ".debug_line" ? undefined : input.chosen.get(target);
    if (chosen !== undefined) return index === chosen;
    const name = sections[index]?.name;
    return typeof name === "string" && input.normalizeName(name) === target;
  };

  const relocate: DwarfFieldRelocator = (field) => {
    if (undecoded.has(field.section)) return null;
    let match: { table: RelocationTable; record: number } | undefined;
    for (const table of tables.get(field.section) ?? []) {
      for (
        let position = firstRecordAt(
          table,
          field.offset - WIDEST_RECORD + 1,
          bits,
          little,
        );
        position < table.count;
        position += 1
      ) {
        const record = table.order?.[position] ?? position;
        const at = record * table.entrySize;
        const start = recordOffset(table.bytes, at, bits, little);
        if (start >= field.offset + field.width) break;
        const entry = readElfRelocationEntryAt(
          table.bytes,
          at,
          bits,
          little,
          table.encoding,
        );
        if (entry === null) return null;
        if (entry.type === 0) continue;
        if (start + (widths?.get(entry.type) ?? 1) <= field.offset) continue;
        if (match !== undefined) return null;
        match = { table, record };
      }
    }
    if (match === undefined) return field.stored;
    const { table, record } = match;
    const entry = readElfRelocationEntryAt(
      table.bytes,
      record * table.entrySize,
      bits,
      little,
      table.encoding,
    );
    if (
      entry === null ||
      entry.offset !== BigInt(field.offset) ||
      widths?.get(entry.type) !== field.width
    )
      return null;
    const symbol = readElfSymbolAt(
      table.symbols,
      entry.symbolIndex * elfSymbolSize(bits),
      bits,
      little,
    );
    if (symbol === null) return null;
    const owner = readElfSymbolSectionReference(
      symbol.section_index,
      entry.symbolIndex,
      sections.length,
      little,
      table.extended,
    );
    if (
      !owner.ok ||
      owner.value.kind !== "section" ||
      !pointsInto(owner.value.index, field.target)
    )
      return null;
    const addend = "addend" in entry ? entry.addend : field.stored;
    const sum = symbol.value + addend;
    const value = BigInt.asUintN(field.width * 8, sum);
    return bits === 64 && table.encoding === "rela" && value !== sum
      ? null
      : value;
  };
  return { relocate, unapplied: [...unapplied] };
};

const recordOffset = (
  bytes: Buffer,
  at: number,
  bits: 32 | 64,
  little: boolean,
): number =>
  bits === 64
    ? Number(readUint64At(bytes, at, little))
    : readUint32At(bytes, at, little);

const firstRecordAt = (
  table: RelocationTable,
  offset: number,
  bits: 32 | 64,
  little: boolean,
): number => {
  let low = 0;
  let high = table.count;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const record = table.order?.[middle] ?? middle;
    if (
      recordOffset(table.bytes, record * table.entrySize, bits, little) < offset
    )
      low = middle + 1;
    else high = middle;
  }
  return low;
};

const recordOrder = async (
  bytes: Buffer,
  entrySize: number,
  bits: 32 | 64,
  little: boolean,
  pause: () => Promise<void>,
): Promise<Uint32Array | null> => {
  const count = bytes.length / entrySize;
  let previous = 0;
  for (let record = 0; record < count; record += 1) {
    if (record % RECORDS_PER_PAUSE === 0) await pause();
    const offset = recordOffset(bytes, record * entrySize, bits, little);
    if (offset < previous)
      return sortRecords(
        count,
        (index) => recordOffset(bytes, index * entrySize, bits, little),
        pause,
      );
    previous = offset;
  }
  return null;
};

const sortRecords = async (
  count: number,
  offsetOf: (record: number) => number,
  pause: () => Promise<void>,
): Promise<Uint32Array> => {
  let sorted = new Uint32Array(count);
  for (let start = 0; start < count; start += SORTED_RECORDS_PER_PAUSE) {
    await pause();
    const run = sorted.subarray(start, start + SORTED_RECORDS_PER_PAUSE);
    for (let index = 0; index < run.length; index += 1)
      run[index] = start + index;
    run.sort((left, right) => offsetOf(left) - offsetOf(right));
  }
  let merged = new Uint32Array(count > SORTED_RECORDS_PER_PAUSE ? count : 0);
  for (let width = SORTED_RECORDS_PER_PAUSE; width < count; width *= 2) {
    for (let start = 0; start < count; start += width * 2) {
      const middle = Math.min(start + width, count);
      const end = Math.min(middle + width, count);
      let left = start;
      let right = middle;
      for (let output = start; output < end; output += 1) {
        if (output % SORTED_RECORDS_PER_PAUSE === 0) await pause();
        const first = sorted[left] ?? 0;
        const second = sorted[right] ?? 0;
        const takeLeft =
          right >= end ||
          (left < middle && offsetOf(first) <= offsetOf(second));
        merged[output] = takeLeft ? first : second;
        if (takeLeft) left += 1;
        else right += 1;
      }
    }
    [sorted, merged] = [merged, sorted];
  }
  return sorted;
};
