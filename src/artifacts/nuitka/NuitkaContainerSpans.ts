import {
  PE_RESOURCE_DATA_ENTRY_BYTES,
  PE_RESOURCE_DIRECTORY_BYTES,
  PE_RESOURCE_ENTRY_BYTES,
  readPeResourceDataEntryFacts,
  readPeResourceDirectoryFacts,
  readPeResourceEntryFacts,
} from "../../domain/pe/peResourceTreeFacts.js";
import { readPeResourceLayout } from "../../domain/pe/peResourceLayout.js";
import type { PeImage } from "../../domain/native/peImage.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import { readElfHeaderFacts } from "../../domain/elfFixedHeader.js";
import {
  elfSectionHeaderWidth,
  readElfSectionHeader,
} from "../../domain/elfSectionHeader.js";
import {
  readFatContainerTable,
  readMachoHeaderPrefixFacts,
} from "../../domain/apple/machoContainer.js";
import { LC } from "../../domain/apple/machoLoadCommandCodes.js";
import {
  MachoLoadCommandCursor,
  readMachoLoadCommandTableHeader,
} from "../../domain/apple/machoLoadCommands.js";
import {
  admitMachoSectionPayload,
  machoSectionBacking,
  machoSectionHeaderSize,
  readMachoSectionHeader,
} from "../../domain/apple/machoSectionHeader.js";
import {
  admitMachoSegmentCommand,
  machoSegmentSectionTableFits,
  readMachoSegmentHeader,
} from "../../domain/apple/machoSegmentHeader.js";
import { NUITKA_CONSTANTS_RESOURCE_TYPE_RCDATA } from "../../domain/nuitka/NuitkaWireFormat.js";
import { NuitkaRangeReader } from "./NuitkaRangeReader.js";

const PE_RESOURCE_TYPE_RCDATA = NUITKA_CONSTANTS_RESOURCE_TYPE_RCDATA;
const MACHO_HEADER_BYTES = 32;
const ELF_SHT_PROGBITS = 1;

export interface NuitkaSectionSpan {
  readonly offset: number;
  readonly size: number;
  readonly endOffset: number;
  readonly machine: number | null;
}

export type NativeContainer =
  | { readonly kind: "pe" }
  | { readonly kind: "elf" }
  | { readonly kind: "macho" }
  | {
      readonly kind: "fat-macho";
      readonly slices: readonly {
        readonly offset: number;
        readonly size: number;
        readonly cpuType?: number;
        readonly cpuSubtype?: number;
      }[];
      readonly tableEnd: number;
    }
  | { readonly kind: "other" };

export const nativeContainerOf = (image: Buffer): NativeContainer => {
  if (image.length >= 2 && image[0] === 0x4d && image[1] === 0x5a)
    return { kind: "pe" };
  if (
    image.length >= 4 &&
    image.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
  )
    return { kind: "elf" };
  if (readMachoHeaderPrefixFacts(image).format !== null)
    return { kind: "macho" };
  const fat = readFatContainerTable(image);
  if (fat.state !== "parsed") return { kind: "other" };
  return {
    kind: "fat-macho",
    slices: fat.slices.flatMap((slice) => {
      if (
        slice.offset > image.length ||
        slice.size > image.length - slice.offset
      )
        return [];
      const { format, identity } = readMachoHeaderPrefixFacts(
        image.subarray(
          slice.offset,
          slice.offset + Math.min(slice.size, MACHO_HEADER_BYTES),
        ),
      );
      if (format === null || identity === null) return [];
      return [
        {
          offset: slice.offset,
          size: slice.size,
          cpuType: identity.cpuType,
          cpuSubtype: identity.cpuSubtype,
        },
      ];
    }),
    tableEnd: fat.tableEnd,
  };
};

export const peResourceDataSpan = (
  image: Buffer,
  reader: NuitkaRangeReader,
  resourceId: number,
): {
  readonly span?:
    | {
        readonly offset: number;
        readonly size: number;
        readonly endOffset: number;
      }
    | undefined;
  readonly machine: number | null;
  readonly limited: boolean;
} => {
  const none = (limited: boolean) => ({
    machine: null as number | null,
    limited,
  });
  try {
    const layout = readPeResourceLayout(image);
    if (layout.size < PE_RESOURCE_DIRECTORY_BYTES) return none(false);
    const root = layout.map(layout.rva, layout.size);
    const within = (at: number, bytes: number): Buffer | undefined =>
      at < 0 || bytes > layout.size - at
        ? undefined
        : reader.read(root + at, bytes);
    const findEntry = (
      directory: Buffer,
      id: number,
    ): { kind: "directory" | "data"; offset: number } | undefined => {
      const facts = readPeResourceDirectoryFacts(directory);
      for (let at = 0; at < facts.entryCount; at += 1) {
        const row = readPeResourceEntryFacts(
          directory.subarray(
            PE_RESOURCE_DIRECTORY_BYTES + at * PE_RESOURCE_ENTRY_BYTES,
            PE_RESOURCE_DIRECTORY_BYTES + (at + 1) * PE_RESOURCE_ENTRY_BYTES,
          ),
        );
        if (row.identity.kind !== "id" || row.identity.id !== id) continue;
        return row.target;
      }
      return undefined;
    };
    const readDirectory = (at: number): Buffer | undefined => {
      const header = within(at, PE_RESOURCE_DIRECTORY_BYTES);
      if (header === undefined) return undefined;
      const rows =
        readPeResourceDirectoryFacts(header).entryCount *
        PE_RESOURCE_ENTRY_BYTES;
      return within(at, PE_RESOURCE_DIRECTORY_BYTES + rows);
    };
    const type = readDirectory(0);
    if (type === undefined) return none(reader.lastReadStoppedByBudget);
    const namesEntry = findEntry(type, PE_RESOURCE_TYPE_RCDATA);
    if (namesEntry === undefined || namesEntry.kind !== "directory")
      return none(false);
    const names = readDirectory(namesEntry.offset);
    if (names === undefined) return none(reader.lastReadStoppedByBudget);
    const languageEntry = findEntry(names, resourceId);
    if (languageEntry === undefined || languageEntry.kind !== "directory")
      return none(false);
    const languages = readDirectory(languageEntry.offset);
    if (languages === undefined) return none(reader.lastReadStoppedByBudget);
    const language = readPeResourceDirectoryFacts(languages);
    const dataEntryRow =
      language.entryCount === 0
        ? undefined
        : readPeResourceEntryFacts(
            languages.subarray(
              PE_RESOURCE_DIRECTORY_BYTES,
              PE_RESOURCE_DIRECTORY_BYTES + PE_RESOURCE_ENTRY_BYTES,
            ),
          );
    if (dataEntryRow === undefined || dataEntryRow.target.kind !== "data")
      return none(false);
    const data = within(
      dataEntryRow.target.offset,
      PE_RESOURCE_DATA_ENTRY_BYTES,
    );
    if (data === undefined) return none(reader.lastReadStoppedByBudget);
    const { rva, size } = readPeResourceDataEntryFacts(data);
    const offset = layout.map(rva, size);
    if (offset < 0 || size <= 0 || size > image.length - offset)
      return { ...none(false), machine: layout.machine };
    return {
      span: { offset, size, endOffset: offset + size },
      machine: layout.machine,
      limited: false,
    };
  } catch (cause) {
    if (cause instanceof ParseFailureError) return none(false);
    throw cause;
  }
};

export const peFileBackedSectionSpans = (
  peImage: PeImage,
): readonly NuitkaSectionSpan[] => {
  const spans: NuitkaSectionSpan[] = [];
  for (const section of peImage.sections) {
    if (section.size === 0 || section.name === ".rsrc") continue;
    spans.push({
      offset: section.raw_offset,
      size: section.size,
      endOffset: section.raw_offset + section.size,
      machine: peImage.pe_machine,
    });
  }
  return spans;
};

const elfSectionName = (strtab: Buffer, nameOffset: number): string => {
  if (nameOffset < 0 || nameOffset >= strtab.length) return "";
  const nul = strtab.indexOf(0, nameOffset);
  return strtab.toString("latin1", nameOffset, nul < 0 ? strtab.length : nul);
};

export const elfNamedSectionSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
  names: readonly string[],
): {
  readonly spans: readonly NuitkaSectionSpan[];
  readonly limited: boolean;
} => {
  const fixed = readElfHeaderFacts(image);
  if (!fixed.ok) return { spans: [], limited: false };
  const header = fixed.value;
  reader.account(header.headerSize);
  const little = header.byteOrder === "little";
  const wide = header.elfClass === 64;
  const fields = new BinaryReader(image, little, "elf");
  const shoff = fields.word(wide ? 40 : 32, wide ? 64 : 32);
  const shentsize = fields.u16(wide ? 58 : 46);
  const shnum = fields.u16(wide ? 60 : 48);
  const shstrndx = fields.u16(wide ? 62 : 50);
  const width = elfSectionHeaderWidth(header.elfClass);
  if (
    shoff <= 0n ||
    shnum === 0 ||
    shentsize < width ||
    shstrndx >= shnum ||
    shoff > BigInt(image.length) ||
    shnum * shentsize > image.length - Number(shoff)
  )
    return { spans: [], limited: false };
  const table = reader.read(Number(shoff), shnum * shentsize);
  if (table === undefined)
    return { spans: [], limited: reader.lastReadStoppedByBudget };
  type ElfSectionRow = Extract<
    ReturnType<typeof readElfSectionHeader>,
    { ok: true }
  >["value"];
  const rows: ElfSectionRow[] = [];
  for (let index = 0; index < shnum; index += 1) {
    const parsed = readElfSectionHeader(
      table.subarray(index * shentsize, (index + 1) * shentsize),
      header.elfClass,
      little,
    );
    if (!parsed.ok) return { spans: [], limited: false };
    rows.push(parsed.value);
  }
  const strtab = rows[shstrndx];
  if (strtab === undefined || strtab.type === 8 || strtab.size === 0n)
    return { spans: [], limited: false };
  const strtabBytes = reader.read(Number(strtab.offset), Number(strtab.size));
  if (strtabBytes === undefined)
    return { spans: [], limited: reader.lastReadStoppedByBudget };
  const spans: NuitkaSectionSpan[] = [];
  for (const row of rows) {
    if (row.type !== ELF_SHT_PROGBITS || row.size === 0n) continue;
    if (!names.includes(elfSectionName(strtabBytes, row.nameOffset))) continue;
    const offset = Number(row.offset);
    const size = Number(row.size);
    if (offset > image.length || size > image.length - offset) continue;
    spans.push({
      offset,
      size,
      endOffset: offset + size,
      machine: header.machine,
    });
  }
  return { spans, limited: false };
};

const machoFixedName = (bytes: Buffer, at: number, width: number): string => {
  const nul = bytes.subarray(at, at + width).indexOf(0);
  return bytes.toString("latin1", at, nul < 0 ? at + width : at + nul);
};

export const machoNamedSectionSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
  slice: { readonly offset: number; readonly size: number },
  names: readonly string[],
): {
  readonly spans: readonly NuitkaSectionSpan[];
  readonly limited: boolean;
} => {
  if (slice.size < MACHO_HEADER_BYTES) return { spans: [], limited: false };
  const header = reader.read(slice.offset, MACHO_HEADER_BYTES);
  if (header === undefined)
    return { spans: [], limited: reader.lastReadStoppedByBudget };
  const parsedTable = readMachoLoadCommandTableHeader(header, slice.size);
  if (!parsedTable.ok || parsedTable.value === null)
    return { spans: [], limited: false };
  const table = parsedTable.value;
  if (!table.wide) return { spans: [], limited: false };
  const commands = reader.read(
    slice.offset + table.headerSize,
    table.commandBytes,
  );
  if (commands === undefined)
    return { spans: [], limited: reader.lastReadStoppedByBudget };
  const cursor = new MachoLoadCommandCursor(table);
  const spans: NuitkaSectionSpan[] = [];
  while (cursor.nextOffset !== null) {
    const read = cursor.read(commands.subarray(cursor.nextOffset));
    if (!read.ok) break;
    const { command, offset, size } = read.value;
    if (command !== LC.SEGMENT_64) continue;
    const parsedSegment = readMachoSegmentHeader(
      commands.subarray(offset, offset + size),
      true,
      table.littleEndian,
    );
    if (!parsedSegment.ok) continue;
    const segment = parsedSegment.value;
    if (!machoSegmentSectionTableFits(segment, size, true)) continue;
    if (!admitMachoSegmentCommand(segment, size, 64, slice.size).ok) continue;
    const sectionBytes = machoSectionHeaderSize(true);
    for (let index = 0; index < segment.sectionCount; index += 1) {
      const sectionAt = offset + segment.headerSize + index * sectionBytes;
      const sectionBytesSlice = commands.subarray(
        sectionAt,
        sectionAt + sectionBytes,
      );
      if (sectionBytesSlice.length < sectionBytes) break;
      if (!names.includes(machoFixedName(commands, sectionAt, 16))) continue;
      const parsedSection = readMachoSectionHeader(
        sectionBytesSlice,
        true,
        table.littleEndian,
      );
      if (!parsedSection.ok) continue;
      const section = parsedSection.value;
      if (section.size === 0n) continue;
      if (!machoSectionBacking(section, segment).onDisk) continue;
      if (!admitMachoSectionPayload(section, slice.size).ok) continue;
      if (section.size > BigInt(Number.MAX_SAFE_INTEGER)) continue;
      const sizeNumber = Number(section.size);
      spans.push({
        offset: slice.offset + section.offset,
        size: sizeNumber,
        endOffset: slice.offset + section.offset + sizeNumber,
        machine: null,
      });
    }
  }
  if (!cursor.finish().ok) return { spans: [], limited: false };
  return { spans, limited: false };
};
