import { setImmediate } from "node:timers/promises";

import { Budget } from "../../domain/budget.js";
import { BinaryResourceFailure } from "../../domain/binaryContainer.js";
import {
  COFF_FORMAT,
  COFF_HEADER_BYTES,
  COFF_RELOCATION_BYTES,
  COFF_SECTION_HEADER_BYTES,
  COFF_STRING_TABLE_SIZE_BYTES,
  COFF_SYMBOL_BYTES,
  coffCharacteristicFlags,
  coffMachineFacts,
  coffReader,
  coffRelocationIgnoresSymbol,
  coffRelocationName,
  coffSectionAlignment,
  coffSectionFlags,
  comdatFor,
  decodeAux,
  decodeCoffHeader,
  decodePrimarySymbol,
  decodeSectionDefinition,
  decodeSectionHeader,
  hasRelocationOverflowFlag,
  isSectionDefinition,
  requireDisjointRanges,
  requireTablePointers,
  sectionNameRef,
  sectionRanges,
  storedCoffName,
  storedNameBytes,
  symbolNameRef,
  symbolRow,
  terminatedLength,
  type CoffHeader,
  type CoffRange,
  type CoffSectionHeader,
  type PrimarySymbol,
  type SectionDefinition,
} from "../../domain/coff/coffObject.js";
import {
  COFF_OBJECT_LIMITATIONS,
  type CoffObject,
  type CoffRelocation,
  type CoffSection,
  type CoffStoredName,
  type CoffSymbol,
  type InspectCoffObjectInput,
} from "../../domain/native/coffObject.js";
import { malformedInput, truncatedInput } from "../../domain/parseFailure.js";
import {
  assertArtifactReadActive,
  readAdmittedRange,
  type StableArtifactHandle,
} from "../../resources/index.js";

export const COFF_TEXT_LIMIT = "max_text_bytes";
const WINDOW_SLOTS = 3640;
const NAME_CHUNK_BYTES = 256;
const NAME_FORMAT = "COFF";

interface Tables {
  readonly symbolOffset: number;
  readonly symbolCount: number;
  readonly stringOffset: number;
  readonly stringBytes: number | null;
}

class NameBudget {
  readonly #budget: Budget;

  constructor(private readonly maximum: number) {
    this.#budget = new Budget(maximum);
  }

  remaining(): number {
    return this.#budget.remaining;
  }

  charge(bytes: Uint8Array): CoffStoredName {
    if (this.#budget.chargeOverCommitting(storedNameBytes(bytes)) > 0)
      throw this.refusal();
    return storedCoffName(bytes);
  }

  refusal(): BinaryResourceFailure {
    const required = this.#budget.used;
    return this.#failure(
      `The selected names need at least ${String(required)} bytes`,
      required,
    );
  }

  unterminated(observed: number): BinaryResourceFailure {
    const atLeast = this.#budget.used + observed;
    return this.#failure(
      `The selected names need more than ${String(this.maximum)} bytes, with ${String(observed)} of the current name read and no terminator yet`,
      { lowerBound: atLeast },
    );
  }

  #failure(
    detail: string,
    requirement: number | { readonly lowerBound: number },
  ): BinaryResourceFailure {
    return new BinaryResourceFailure(
      "structure",
      this.maximum,
      `${detail}, above max_text_bytes (${String(this.maximum)})`,
      COFF_TEXT_LIMIT,
      "bytes",
      requirement,
    );
  }
}

const readTables = async (
  handle: StableArtifactHandle,
  header: CoffHeader,
): Promise<Tables> => {
  const { symbolTableOffset: symbolOffset, symbolCount } = header;
  if (symbolCount === 0 && symbolOffset === 0)
    return { symbolOffset, symbolCount, stringOffset: 0, stringBytes: null };
  const stringOffset = symbolOffset + symbolCount * COFF_SYMBOL_BYTES;
  if (stringOffset > handle.size)
    throw truncatedInput(
      COFF_FORMAT,
      `COFF symbol table of ${String(symbolCount)} symbols at offset ${String(symbolOffset)} ends past the ${String(handle.size)}-byte file`,
      {
        offset: symbolOffset,
        field: "symbol table",
        extent: {
          availableBytes: Math.max(0, handle.size - symbolOffset),
          requiredBytes: symbolCount * COFF_SYMBOL_BYTES,
        },
      },
    );
  if (stringOffset === handle.size)
    return { symbolOffset, symbolCount, stringOffset, stringBytes: null };
  if (stringOffset + COFF_STRING_TABLE_SIZE_BYTES > handle.size)
    throw truncatedInput(
      COFF_FORMAT,
      `COFF string table at offset ${String(stringOffset)} has fewer than ${String(COFF_STRING_TABLE_SIZE_BYTES)} bytes for its size field`,
      { offset: stringOffset, field: "string table" },
    );
  const sizeField = await readAdmittedRange(
    NAME_FORMAT,
    handle,
    stringOffset,
    COFF_STRING_TABLE_SIZE_BYTES,
  );
  const stringBytes = coffReader(sizeField).u32(0);
  if (stringBytes < COFF_STRING_TABLE_SIZE_BYTES)
    throw malformedInput(
      COFF_FORMAT,
      `COFF string table declares ${String(stringBytes)} bytes, fewer than its ${String(COFF_STRING_TABLE_SIZE_BYTES)}-byte size field`,
      { offset: stringOffset, field: "string table size" },
    );
  if (stringOffset + stringBytes > handle.size)
    throw truncatedInput(
      COFF_FORMAT,
      `COFF string table declares ${String(stringBytes)} bytes at offset ${String(stringOffset)}, past the ${String(handle.size)}-byte file`,
      {
        offset: stringOffset,
        field: "string table size",
        extent: {
          availableBytes: handle.size - stringOffset,
          requiredBytes: stringBytes,
        },
      },
    );
  return { symbolOffset, symbolCount, stringOffset, stringBytes };
};

const readTableName = async (
  handle: StableArtifactHandle,
  tables: Tables,
  offset: number,
  budget: NameBudget,
  field: string,
): Promise<CoffStoredName> => {
  const { stringBytes, stringOffset } = tables;
  if (
    stringBytes === null ||
    offset < COFF_STRING_TABLE_SIZE_BYTES ||
    offset >= stringBytes
  )
    throw malformedInput(
      COFF_FORMAT,
      `COFF ${field} names string-table offset ${String(offset)}, outside the ${String(stringBytes ?? 0)}-byte string table`,
      { field },
    );
  const parts: Buffer[] = [];
  let length = 0;
  let cursor = offset;
  for (;;) {
    const room = budget.remaining() + 1 - length;
    if (room <= 0) throw budget.unterminated(length);
    const size = Math.min(NAME_CHUNK_BYTES, stringBytes - cursor, room);
    if (size <= 0)
      throw malformedInput(
        COFF_FORMAT,
        `COFF ${field} at string-table offset ${String(offset)} has no terminator inside the string table`,
        { field },
      );
    const chunk = await readAdmittedRange(
      NAME_FORMAT,
      handle,
      stringOffset + cursor,
      size,
    );
    const end = terminatedLength(chunk);
    parts.push(chunk.subarray(0, end));
    length += end;
    if (end < chunk.length) break;
    cursor += size;
  }
  return budget.charge(Buffer.concat(parts));
};

interface SelectedSymbol {
  readonly index: number;
  readonly primary: PrimarySymbol;
  readonly aux: Buffer[];
}

interface SymbolScan {
  readonly primaryCount: number;
  readonly definitions: ReadonlyMap<number, SectionDefinition>;
  readonly selected: readonly SelectedSymbol[];
}

const NUL_SEARCH_BYTES = 4096;
const RELOCATION_CHUNK_RECORDS = 6000;

const lastStringTerminator = async (
  handle: StableArtifactHandle,
  tables: Tables,
): Promise<number> => {
  const { stringBytes, stringOffset } = tables;
  for (let end = stringBytes ?? 0; end > COFF_STRING_TABLE_SIZE_BYTES;) {
    const start = Math.max(
      COFF_STRING_TABLE_SIZE_BYTES,
      end - NUL_SEARCH_BYTES,
    );
    const chunk = await readAdmittedRange(
      NAME_FORMAT,
      handle,
      stringOffset + start,
      end - start,
    );
    const at = chunk.lastIndexOf(0);
    if (at !== -1) return start + at;
    end = start;
  }
  return -1;
};

const stringReferences = async (
  handle: StableArtifactHandle,
  tables: Tables,
) => {
  const terminator = await lastStringTerminator(handle, tables);
  return (offset: number, what: string): void => {
    if (offset >= COFF_STRING_TABLE_SIZE_BYTES && offset <= terminator) return;
    throw malformedInput(
      COFF_FORMAT,
      `COFF ${what} names string-table offset ${String(offset)}, which is outside the ${String(tables.stringBytes ?? 0)}-byte string table or has no terminator in it`,
      { field: what },
    );
  };
};

const requireRelocationSymbols = async (
  handle: StableArtifactHandle,
  { machine, symbolCount }: { machine: number; symbolCount: number },
  runs: readonly RelocationRun[],
  signal: AbortSignal | undefined,
): Promise<void> => {
  for (const run of runs)
    for (let at = 0; at < run.entries; at += RELOCATION_CHUNK_RECORDS) {
      assertArtifactReadActive(signal);
      const count = Math.min(RELOCATION_CHUNK_RECORDS, run.entries - at);
      const bytes = await readAdmittedRange(
        NAME_FORMAT,
        handle,
        run.first + at * COFF_RELOCATION_BYTES,
        count * COFF_RELOCATION_BYTES,
      );
      const reader = coffReader(bytes);
      for (let record = 0; record < count; record += 1) {
        const base = record * COFF_RELOCATION_BYTES;
        const symbolIndex = reader.u32(base + 4);
        if (
          symbolIndex >= symbolCount &&
          !coffRelocationIgnoresSymbol(machine, reader.u16(base + 8))
        )
          throw malformedRelocation(run, at + record, symbolIndex, symbolCount);
      }
      await setImmediate();
    }
};

const scanSymbols = async (
  handle: StableArtifactHandle,
  tables: Tables,
  sectionCount: number,
  requireName: (offset: number, what: string) => void,
  page: { readonly offset: number; readonly limit: number } | null,
  signal: AbortSignal | undefined,
): Promise<SymbolScan> => {
  const definitions = new Map<number, SectionDefinition>();
  const selected: SelectedSymbol[] = [];
  let pending:
    | {
        primary: PrimarySymbol;
        index: number;
        keep: boolean;
        aux: Buffer[];
        left: number;
      }
    | undefined;
  let primaryCount = 0;
  let index = 0;
  const settle = () => {
    if (pending === undefined) return;
    const { primary, aux, keep } = pending;
    if (isSectionDefinition(primary) && aux[0] !== undefined)
      definitions.set(primary.sectionNumber, decodeSectionDefinition(aux[0]));
    if (keep) selected.push({ index: pending.index, primary, aux });
    pending = undefined;
  };
  while (index < tables.symbolCount) {
    assertArtifactReadActive(signal);
    const slots = Math.min(WINDOW_SLOTS, tables.symbolCount - index);
    const window = await readAdmittedRange(
      NAME_FORMAT,
      handle,
      tables.symbolOffset + index * COFF_SYMBOL_BYTES,
      slots * COFF_SYMBOL_BYTES,
    );
    for (let slot = 0; slot < slots; slot += 1, index += 1) {
      const bytes = window.subarray(
        slot * COFF_SYMBOL_BYTES,
        (slot + 1) * COFF_SYMBOL_BYTES,
      );
      if (pending !== undefined) {
        pending.aux.push(Buffer.from(bytes));
        pending.left -= 1;
        if (pending.left === 0) settle();
        continue;
      }
      const primary = decodePrimarySymbol(bytes);
      const reference = symbolNameRef(primary.nameField);
      if (reference.kind === "table")
        requireName(reference.offset, `symbol ${String(index)} name`);
      if (primary.sectionNumber < -2 || primary.sectionNumber > sectionCount)
        throw malformedInput(
          COFF_FORMAT,
          `COFF symbol ${String(index)} names section ${String(primary.sectionNumber)}, but the object has ${String(sectionCount)} sections`,
          {
            offset: tables.symbolOffset + index * COFF_SYMBOL_BYTES,
            field: "symbol section number",
          },
        );
      if (index + 1 + primary.auxCount > tables.symbolCount)
        throw malformedInput(
          COFF_FORMAT,
          `COFF symbol ${String(index)} declares ${String(primary.auxCount)} auxiliary records, past the end of the ${String(tables.symbolCount)}-slot symbol table`,
          {
            offset: tables.symbolOffset + index * COFF_SYMBOL_BYTES,
            field: "auxiliary symbol count",
          },
        );
      const keep =
        page !== null &&
        primaryCount >= page.offset &&
        selected.length + (pending === undefined ? 0 : 1) < page.limit;
      primaryCount += 1;
      pending = {
        primary,
        index,
        keep,
        aux: [],
        left: primary.auxCount,
      };
      if (primary.auxCount === 0) settle();
    }
    await setImmediate();
  }
  return { primaryCount, definitions, selected };
};

const sectionTable = async (
  handle: StableArtifactHandle,
  header: CoffHeader,
): Promise<CoffSectionHeader[]> => {
  const offset = COFF_HEADER_BYTES + header.optionalHeaderBytes;
  const bytes = header.sectionCount * COFF_SECTION_HEADER_BYTES;
  if (offset + bytes > handle.size)
    throw truncatedInput(
      COFF_FORMAT,
      `COFF section table of ${String(header.sectionCount)} sections at offset ${String(offset)} ends past the ${String(handle.size)}-byte file`,
      {
        offset,
        field: "section table",
        extent: {
          availableBytes: Math.max(0, handle.size - offset),
          requiredBytes: bytes,
        },
      },
    );
  if (bytes === 0) return [];
  const table = await readAdmittedRange(NAME_FORMAT, handle, offset, bytes);
  return Array.from({ length: header.sectionCount }, (_, at) => {
    const section = decodeSectionHeader(table, at + 1);
    requireTablePointers(section);
    return section;
  });
};

interface RelocationRun {
  readonly section: CoffSectionHeader;
  readonly first: number;
  readonly entries: number;
  readonly declared: number;
}

const relocationRuns = async (
  handle: StableArtifactHandle,
  sections: readonly CoffSectionHeader[],
): Promise<RelocationRun[]> => {
  const runs: RelocationRun[] = [];
  for (const section of sections) {
    const overflow =
      hasRelocationOverflowFlag(section.characteristics) &&
      section.relocationCount === 0xffff;
    if (!overflow) {
      runs.push({
        section,
        first: section.relocationOffset,
        entries: section.relocationCount,
        declared: section.relocationCount,
      });
      continue;
    }
    if (section.relocationOffset + COFF_RELOCATION_BYTES > handle.size)
      throw truncatedInput(
        COFF_FORMAT,
        `COFF section ${String(section.index)} flags relocation overflow, but its first relocation at offset ${String(section.relocationOffset)} is past the file`,
        { offset: section.relocationOffset, field: "relocation overflow" },
      );
    const record = await readAdmittedRange(
      NAME_FORMAT,
      handle,
      section.relocationOffset,
      COFF_RELOCATION_BYTES,
    );
    const declared = coffReader(record).u32(0);
    if (declared < 1)
      throw malformedInput(
        COFF_FORMAT,
        `COFF section ${String(section.index)} flags relocation overflow with a count of ${String(declared)}`,
        { offset: section.relocationOffset, field: "relocation overflow" },
      );
    runs.push({
      section,
      first: section.relocationOffset + COFF_RELOCATION_BYTES,
      entries: declared - 1,
      declared,
    });
  }
  return runs;
};

const sectionRows = async (
  handle: StableArtifactHandle,
  tables: Tables,
  sections: readonly CoffSectionHeader[],
  runs: readonly RelocationRun[],
  definitions: ReadonlyMap<number, SectionDefinition>,
  page: { readonly offset: number; readonly limit: number },
  budget: NameBudget,
): Promise<CoffSection[]> => {
  const rows: CoffSection[] = [];
  for (const section of sections.slice(page.offset, page.offset + page.limit)) {
    const reference = sectionNameRef(section.nameField);
    const name =
      reference.inline !== null
        ? budget.charge(reference.inline)
        : await readTableName(
            handle,
            tables,
            reference.tableOffset ?? 0,
            budget,
            `section ${String(section.index)} name`,
          );
    rows.push({
      index: section.index,
      name,
      size_of_raw_data: section.rawDataSize,
      raw_data_offset: section.rawDataOffset,
      relocation_offset: section.relocationOffset,
      relocation_count: runs[section.index - 1]?.entries ?? 0,
      line_number_offset: section.lineNumberOffset,
      line_number_count: section.lineNumberCount,
      characteristics: section.characteristics,
      flags: coffSectionFlags(section.characteristics),
      alignment: coffSectionAlignment(section.characteristics),
      comdat: comdatFor(section, definitions.get(section.index)),
    });
  }
  return rows;
};

const symbolRows = async (
  handle: StableArtifactHandle,
  tables: Tables,
  selected: readonly SelectedSymbol[],
  budget: NameBudget,
): Promise<CoffSymbol[]> => {
  const rows: CoffSymbol[] = [];
  for (const { index, primary, aux } of selected) {
    const reference = symbolNameRef(primary.nameField);
    const name =
      reference.kind === "short"
        ? budget.charge(reference.bytes)
        : await readTableName(
            handle,
            tables,
            reference.offset,
            budget,
            `symbol ${String(index)} name`,
          );
    rows.push(
      symbolRow(
        index,
        primary,
        name,
        decodeAux(primary, aux, (bytes) => budget.charge(bytes)),
      ),
    );
  }
  return rows;
};

const malformedRelocation = (
  run: RelocationRun,
  ordinal: number,
  symbolIndex: number,
  symbolCount: number,
) =>
  malformedInput(
    COFF_FORMAT,
    `COFF relocation ${String(ordinal)} of section ${String(run.section.index)} names symbol ${String(symbolIndex)}, but the object has ${String(symbolCount)} symbol slots`,
    {
      offset: run.first + ordinal * COFF_RELOCATION_BYTES,
      field: "relocation symbol index",
    },
  );

const relocationRows = async (
  handle: StableArtifactHandle,
  machine: number,
  symbolCount: number,
  runs: readonly RelocationRun[],
  page: { readonly offset: number; readonly limit: number },
): Promise<CoffRelocation[]> => {
  const rows: CoffRelocation[] = [];
  let skipped = 0;
  for (const run of runs) {
    if (rows.length >= page.limit) break;
    if (skipped + run.entries <= page.offset) {
      skipped += run.entries;
      continue;
    }
    const start = Math.max(0, page.offset - skipped);
    const count = Math.min(run.entries - start, page.limit - rows.length);
    skipped += run.entries;
    const bytes = await readAdmittedRange(
      NAME_FORMAT,
      handle,
      run.first + start * COFF_RELOCATION_BYTES,
      count * COFF_RELOCATION_BYTES,
    );
    const reader = coffReader(bytes);
    for (let at = 0; at < count; at += 1) {
      const symbolIndex = reader.u32(at * COFF_RELOCATION_BYTES + 4);
      const type = reader.u16(at * COFF_RELOCATION_BYTES + 8);
      if (
        symbolIndex >= symbolCount &&
        !coffRelocationIgnoresSymbol(machine, type)
      )
        throw malformedRelocation(run, start + at, symbolIndex, symbolCount);
      rows.push({
        section_index: run.section.index,
        ordinal: start + at,
        address: reader.u32(at * COFF_RELOCATION_BYTES),
        symbol_index: symbolIndex,
        type,
        type_name: coffRelocationName(machine, type),
      });
    }
  }
  return rows;
};

export const parseCoffObjectFromHandle = async (
  handle: StableArtifactHandle,
  artifact: CoffObject["artifact"],
  input: InspectCoffObjectInput,
  signal?: AbortSignal,
): Promise<CoffObject> => {
  const header = decodeCoffHeader(handle.prefix, handle.size);
  const sections = await sectionTable(handle, header);
  const runs = await relocationRuns(handle, sections);
  const tables = await readTables(handle, header);
  const ranges: CoffRange[] = [
    {
      offset: 0,
      length:
        COFF_HEADER_BYTES +
        header.optionalHeaderBytes +
        sections.length * COFF_SECTION_HEADER_BYTES,
      label: "headers",
    },
    ...sections.flatMap((section, at) =>
      sectionRanges(section, runs[at]?.declared ?? 0),
    ),
  ];
  if (tables.symbolCount > 0)
    ranges.push({
      offset: tables.symbolOffset,
      length: tables.symbolCount * COFF_SYMBOL_BYTES,
      label: "symbol table",
    });
  if (tables.stringBytes !== null)
    ranges.push({
      offset: tables.stringOffset,
      length: tables.stringBytes,
      label: "string table",
    });
  requireDisjointRanges(ranges, handle.size);
  assertArtifactReadActive(signal);

  const symbolPage =
    input.view === "symbols"
      ? { offset: input.offset, limit: input.limit }
      : null;
  const requireName = await stringReferences(handle, tables);
  for (const section of sections) {
    const reference = sectionNameRef(section.nameField);
    if (reference.inline === null)
      requireName(
        reference.tableOffset ?? 0,
        `section ${String(section.index)} name`,
      );
  }
  await requireRelocationSymbols(
    handle,
    { machine: header.machine, symbolCount: tables.symbolCount },
    runs,
    signal,
  );
  const scan = await scanSymbols(
    handle,
    tables,
    sections.length,
    requireName,
    symbolPage,
    signal,
  );
  const page = { offset: input.offset, limit: input.limit };
  const budget = new NameBudget(input.max_text_bytes);
  const relocationTotal = runs.reduce((sum, run) => sum + run.entries, 0);
  const rows = {
    sections:
      input.view === "sections"
        ? await sectionRows(
            handle,
            tables,
            sections,
            runs,
            scan.definitions,
            page,
            budget,
          )
        : [],
    symbols:
      input.view === "symbols"
        ? await symbolRows(handle, tables, scan.selected, budget)
        : [],
    relocations:
      input.view === "relocations"
        ? await relocationRows(
            handle,
            header.machine,
            tables.symbolCount,
            runs,
            page,
          )
        : [],
  };
  assertArtifactReadActive(signal);

  const totals = {
    sections: sections.length,
    symbols: scan.primaryCount,
    relocations: relocationTotal,
  };
  const returned = rows[input.view].length;
  const end = input.offset + returned;
  const total = totals[input.view];
  return {
    artifact,
    format: "coff-object",
    header: {
      machine: {
        value: header.machine,
        name: coffMachineFacts(header.machine)?.name ?? null,
      },
      section_count: header.sectionCount,
      timestamp: header.timestamp,
      symbol_table_offset: header.symbolTableOffset,
      symbol_count: header.symbolCount,
      optional_header_bytes: header.optionalHeaderBytes,
      characteristics: header.characteristics,
      characteristic_flags: coffCharacteristicFlags(header.characteristics),
      string_table_bytes: tables.stringBytes,
    },
    coverage: {
      sections: { status: "complete", total: totals.sections },
      symbols: {
        status: "complete",
        total: totals.symbols,
        slots: tables.symbolCount,
      },
      relocations: { status: "complete", total: totals.relocations },
    },
    page: {
      view: input.view,
      offset: input.offset,
      limit: input.limit,
      returned,
      total,
      next_offset: end < total ? end : null,
    },
    sections: rows.sections,
    symbols: rows.symbols,
    relocations: rows.relocations,
    limitations: [
      COFF_OBJECT_LIMITATIONS.notRead,
      ...(tables.symbolCount === 0 ? [COFF_OBJECT_LIMITATIONS.noSymbols] : []),
      ...(tables.stringBytes === null
        ? [COFF_OBJECT_LIMITATIONS.noStrings]
        : []),
    ],
  };
};
