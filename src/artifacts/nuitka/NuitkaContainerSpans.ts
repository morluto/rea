/** Native container facts shared by the Nuitka locators.
 *
 * The carrier locator (KAX/KAY/TOC payloads) and the constants blob locator
 * (`.bytecode` anchors) need the same container facts: which native container
 * an image is, the data range of one `RT_RCDATA` resource, the file-backed PE
 * sections, named ELF sections and named Mach-O sections per slice. One owner
 * decodes each container table here; the locators only choose the section
 * names and what to admit inside the spans. Every read goes through the
 * caller's `NuitkaRangeReader`, so decoded bytes count against its budget and
 * a budget stop reports `limited` instead of "no such section".
 */
import {
  PE_RESOURCE_DATA_ENTRY_BYTES,
  PE_RESOURCE_DIRECTORY_BYTES,
  PE_RESOURCE_ENTRY_BYTES,
  readPeResourceDataEntryFacts,
  readPeResourceDirectoryFacts,
  readPeResourceEntryFacts,
} from "../../domain/pe/peResourceTreeFacts.js";
import { readPeImageHeaders } from "../../domain/pe/peImageHeaders.js";
import { readPeResourceLayout } from "../../domain/pe/peResourceLayout.js";
import { readPeSectionHeader } from "../../domain/peSectionHeader.js";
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
import { NUITKA_CONSTANTS_RESOURCE_TYPE_RCDATA } from "../../domain/nuitka/NuitkaWireFormat.js";
import { NuitkaRangeReader } from "./NuitkaRangeReader.js";

const PE_RESOURCE_TYPE_RCDATA = NUITKA_CONSTANTS_RESOURCE_TYPE_RCDATA;
const PE_SECTION_HEADER_BYTES = 40;
const MACHO_HEADER_BYTES = 32;
const MACHO_LC_SEGMENT_64 = 0x19;
const MACHO_SEGMENT_COMMAND_BYTES = 72;
const MACHO_SECTION_COMMAND_BYTES = 80;
const ELF_SHT_PROGBITS = 1;

/** A byte range inside the image, `offset` (inclusive) to `endOffset`
 * (exclusive). */
export interface NuitkaSectionSpan {
  readonly offset: number;
  readonly size: number;
  readonly endOffset: number;
  /** Host header machine value (ELF `e_machine`, PE COFF `machine`); the
   * layout never depends on it, it is only recorded. `null` where the
   * container declares none. */
  readonly machine: number | null;
}

/** The native container an image opens with, or `other`. A fat container
 * lists only the slices that lie inside the file and open as Mach-O. */
export type NativeContainer =
  | { readonly kind: "pe" }
  | { readonly kind: "elf" }
  | { readonly kind: "macho" }
  | {
      readonly kind: "fat-macho";
      readonly slices: readonly {
        readonly offset: number;
        readonly size: number;
        /** CPU type and subtype read from the slice's own thin header. */
        readonly cpuType?: number;
        readonly cpuSubtype?: number;
      }[];
      /** End of the fat table; the caller accounts it against its budget. */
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
  // Slice identity comes from each slice's own thin header, not the CPU
  // declaration in the fat table: `arm64e` is an ARM64 type with its own
  // subtype, so the subtype must travel with the type or two slices of one
  // container share a name. A slice that is not a Mach-O image never
  // pollutes the others. Alignment/range strictness belongs to the container
  // owner, not to the locators, so only file bounds are enforced here.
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

/** Cursor walk to the data entry of `RT_RCDATA/<resourceId>`; only the
 * directory records on the selected path are read, never the resource bytes.
 * `span` is `undefined` when the directory holds no such resource or its data
 * entry does not lie inside the image; `limited` when the budget stops the
 * walk. */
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

/** The file-backed PE sections: every non-empty section other than the
 * resource directory, which the resource-directory walk owns. Whether a
 * declared range lies inside the file is the caller's decision, because an
 * overlay-carrier section may legitimately end at the physical file end.
 * `headers` spared a repeat read when the caller already decoded them;
 * `undefined` when the section table does not decode. */
export const peFileBackedSectionSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
  headers?: ReturnType<typeof readPeImageHeaders>,
): readonly NuitkaSectionSpan[] | undefined => {
  let parsed: ReturnType<typeof readPeImageHeaders>;
  try {
    parsed = headers ?? readPeImageHeaders(image);
  } catch (cause) {
    if (cause instanceof ParseFailureError) return undefined;
    throw cause;
  }
  if (headers === undefined) reader.account(parsed.headerSize);
  const spans: NuitkaSectionSpan[] = [];
  for (let index = 0; index < parsed.sectionCount; index += 1) {
    const row = readPeSectionHeader(
      parsed.sectionTable.subarray(
        index * PE_SECTION_HEADER_BYTES,
        (index + 1) * PE_SECTION_HEADER_BYTES,
      ),
    );
    // A section table that does not decode is not a usable container.
    if (!row.ok) return undefined;
    const section = row.value;
    if (section.size === 0 || section.name === ".rsrc") continue;
    spans.push({
      offset: section.offset,
      size: section.size,
      endOffset: section.offset + section.size,
      machine: parsed.machine,
    });
  }
  return spans;
};

const elfSectionName = (strtab: Buffer, nameOffset: number): string => {
  if (nameOffset < 0 || nameOffset >= strtab.length) return "";
  const nul = strtab.indexOf(0, nameOffset);
  return strtab.toString("latin1", nameOffset, nul < 0 ? strtab.length : nul);
};

/** The ELF PROGBITS sections named in `names`. Only the fixed header and the
 * section headers are read; `e_machine` is recorded, never consulted. */
export const elfNamedSectionSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
  names: readonly string[],
): {
  readonly spans: readonly NuitkaSectionSpan[];
  readonly limited: boolean;
} => {
  // Admission stops at the common framing facts: fixture-grade and real
  // images alike keep the payload decidable without version/e_machine checks.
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

/** The 64-bit sections named in `names` inside one Mach-O slice. Load
 * commands are read once within the slice bounds; the returned offsets are
 * absolute, with the slice base already added. */
export const machoNamedSectionSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
  slice: { readonly offset: number; readonly size: number },
  names: readonly string[],
): {
  readonly spans: readonly NuitkaSectionSpan[];
  readonly limited: boolean;
} => {
  const header = reader.read(slice.offset, MACHO_HEADER_BYTES);
  if (header === undefined)
    return { spans: [], limited: reader.lastReadStoppedByBudget };
  const facts = readMachoHeaderPrefixFacts(header);
  // Only 64-bit images carry Nuitka payloads; others are skip.
  if (facts.format === null || !facts.format.wide)
    return { spans: [], limited: false };
  const little = facts.format.littleEndian;
  const fields = new BinaryReader(header, little, "Mach-O");
  const ncmds = fields.u32(16);
  const sizeofcmds = fields.u32(20);
  const commands = reader.read(
    slice.offset + facts.format.headerSize,
    sizeofcmds,
  );
  if (commands === undefined)
    return { spans: [], limited: reader.lastReadStoppedByBudget };
  const commandReader = new BinaryReader(commands, little, "Mach-O");
  const spans: NuitkaSectionSpan[] = [];
  let cursor = 0;
  for (let index = 0; index < ncmds; index += 1) {
    if (cursor + 8 > commands.length) break;
    const cmd = commandReader.u32(cursor);
    const cmdsize = commandReader.u32(cursor + 4);
    if (cmdsize < 8 || cursor + cmdsize > commands.length) break;
    if (cmd === MACHO_LC_SEGMENT_64 && cmdsize >= MACHO_SEGMENT_COMMAND_BYTES) {
      const nsects = commandReader.u32(cursor + 64);
      for (let sect = 0; sect < nsects; sect += 1) {
        const at =
          cursor +
          MACHO_SEGMENT_COMMAND_BYTES +
          sect * MACHO_SECTION_COMMAND_BYTES;
        if (at + MACHO_SECTION_COMMAND_BYTES > commands.length) break;
        if (!names.includes(machoFixedName(commands, at, 16))) continue;
        const size = Number(commandReader.word(at + 40, 64));
        const offset = commandReader.u32(at + 48);
        if (size <= 0 || offset > slice.size || size > slice.size - offset)
          continue;
        spans.push({
          offset: slice.offset + offset,
          size,
          endOffset: slice.offset + offset + size,
          machine: null,
        });
      }
    }
    cursor += cmdsize;
  }
  return { spans, limited: false };
};
