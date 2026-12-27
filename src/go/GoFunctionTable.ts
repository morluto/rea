import type {
  GoFunctionEntry,
  GoFunctionTable,
} from "../domain/go/goFunctionTable.js";
import {
  BinaryFormatFailure,
  BinaryReader,
  BinaryResourceFailure,
  mappedFileOffset,
  requireBinaryTableBudget,
  type BinaryContainer,
  type ImageSection,
} from "../domain/binaryContainer.js";
import { readByteSourceSlice, type ByteSource } from "../domain/byteSource.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
import { assertArtifactReadLength } from "../resources/index.js";

const FUNCTION_BYTES = 8 * 1024 * 1024;
const NAME_BYTES = 1024 * 1024;
const MAPPING_COMPARISONS = 4 * 1024 * 1024;
const ROWS_PER_BATCH = 128;

export const GO_FUNCTION_LIMITS = {
  representation: "go_function_representation_bytes",
  names: "go_function_name_search_bytes",
  mappings: "go_function_mapping_comparisons",
} as const;

type ElfSection = Extract<ImageSection, { format: "elf" }>;

interface GoFunctionTableOptions {
  readonly structureBytes?: number | undefined;
  readonly checkActive?: (() => void) | undefined;
  readonly pause?: (() => Promise<void>) | undefined;
}

const unavailable = (
  reason: "not-found" | "unsupported" | "malformed",
  limitation: string,
  section?: ElfSection,
): GoFunctionTable => ({
  state: "unavailable",
  table:
    section === undefined
      ? null
      : { offset: section.offset, bytes: section.size },
  reason,
  limitation,
  entries: [],
});

function malformed(detail: string): never {
  throw new BinaryFormatFailure("malformed", `Go pclntab: ${detail}`);
}

const verifySection = (
  container: BinaryContainer,
  section: ElfSection,
): void => {
  let address: bigint | undefined;
  for (const mapping of container.mappings) {
    const delta = section.offset - mapping.offset;
    if (delta < 0 || section.size > mapping.size - delta) continue;
    const candidate = mapping.address + BigInt(delta);
    if (address !== undefined && address !== candidate)
      malformed("section has ambiguous virtual identities");
    address = candidate;
  }
  if (
    address === undefined ||
    address !== section.address ||
    mappedFileOffset(
      container.mappings,
      address,
      section.size,
      container.zero_fills,
    ) !== section.offset
  )
    malformed("section is not covered by a unique file-backed load mapping");
};

export const readGoFunctionTable = async (
  source: ByteSource,
  container: BinaryContainer,
  options?: GoFunctionTableOptions,
): Promise<GoFunctionTable> => {
  options?.checkActive?.();
  if (
    container.format !== "elf" ||
    container.bits !== 64 ||
    container.byte_order !== "little" ||
    container.architecture !== "amd64"
  )
    return unavailable(
      "unsupported",
      "Function-table inspection currently covers ELF64 little-endian amd64 images only.",
    );
  if (container.elf.type !== 2)
    return unavailable(
      "unsupported",
      "Relocatable, PIE and shared images require additional text-base/relocation facts.",
    );
  const tables = container.sections.filter(
    (section): section is ElfSection =>
      section.format === "elf" && section.name === ".gopclntab",
  );
  const section = tables[0];
  if (section === undefined)
    return unavailable(
      "not-found",
      "No named .gopclntab section was observed; absent metadata does not establish absence of Go functions.",
    );
  if (
    tables.length !== 1 ||
    !section.file_backed ||
    !section.read_only ||
    section.compressed ||
    section.size < 72
  )
    return unavailable(
      "malformed",
      "The .gopclntab section is ambiguous, unbacked, compressed, writable or shorter than its header.",
    );
  try {
    if (section.offset < 0 || section.size > source.size - section.offset)
      malformed("section range leaves the file");
    verifySection(container, section);
    requireBinaryTableBudget(
      BigInt(section.size),
      "Go pclntab section",
      options?.structureBytes,
    );
    const bytes = await readByteSourceSlice(
      source,
      section.offset,
      section.size,
    );
    assertArtifactReadLength(
      "Go pclntab section",
      section.offset,
      section.size,
      bytes.length,
    );
    options?.checkActive?.();
    const reader = new BinaryReader(bytes, true, "Go pclntab");
    if (reader.u32(0) !== 0xffff_fff1)
      return unavailable(
        "unsupported",
        "Only the Go 1.20 pclntab magic/layout is decoded; other layouts remain unknown.",
        section,
      );
    return await decodeTable(reader, container, section, options);
  } catch (cause: unknown) {
    if (!(cause instanceof BinaryFormatFailure)) throw cause;
    return unavailable("malformed", cause.message, section);
  }
};

interface TableFacts {
  readonly count: number;
  readonly textStart: bigint;
  readonly names: number;
  readonly namesEnd: number;
  readonly functions: number;
  readonly tableEnd: number;
}

const tableFacts = (reader: BinaryReader): TableFacts => {
  const end = reader.bytes.length;
  if (reader.u16(4) !== 0 || reader.u8(6) !== 1 || reader.u8(7) !== 8)
    malformed(
      "header padding, instruction quantum or pointer width is invalid",
    );
  const count = reader.word(8, 64);
  const representation = count * 256n;
  if (representation > BigInt(FUNCTION_BYTES))
    throw representationLimit(
      "Go function records exceed the 8 MiB representation admission budget",
      representation,
    );
  const offsets = [32, 40, 48, 56, 64].map((offset) => reader.word(offset, 64));
  let previous = 72n;
  for (const offset of offsets) {
    if (offset < previous || offset > BigInt(end))
      malformed("subtable offsets are unordered or leave the section");
    previous = offset;
  }
  const names = Number(offsets[0]);
  const namesEnd = Number(offsets[1]);
  const functions = Number(offsets[4]);
  const tableEnd = functions + (Number(count) * 2 + 1) * 4;
  if (tableEnd > end) malformed("declared function table leaves the section");
  return {
    count: Number(count),
    textStart: reader.word(24, 64),
    names,
    namesEnd,
    functions,
    tableEnd,
  };
};

const representationLimit = (message: string, required: number | bigint) =>
  new BinaryResourceFailure(
    "structure",
    FUNCTION_BYTES,
    message,
    GO_FUNCTION_LIMITS.representation,
    "bytes",
    required,
  );

const nameSearchLimit = (required: number) =>
  new BinaryResourceFailure(
    "structure",
    NAME_BYTES,
    "Go function names exceed the cumulative 1 MiB search budget",
    GO_FUNCTION_LIMITS.names,
    "bytes",
    { lowerBound: required },
  );

const decodeTable = async (
  reader: BinaryReader,
  container: BinaryContainer,
  section: ElfSection,
  options: GoFunctionTableOptions | undefined,
): Promise<GoFunctionTable> => {
  const { bytes } = reader;
  const facts = tableFacts(reader);
  const mappingComparisons =
    facts.count * (container.mappings.length * 2 + container.zero_fills.length);
  if (mappingComparisons > MAPPING_COMPARISONS)
    throw new BinaryResourceFailure(
      "search",
      MAPPING_COMPARISONS,
      "Go function address checks exceed the cumulative mapping-comparison budget",
      GO_FUNCTION_LIMITS.mappings,
      undefined,
      mappingComparisons,
    );
  const texts = container.sections.filter(
    (item): item is ElfSection =>
      item.format === "elf" && item.name === ".text",
  );
  const text = texts[0];
  if (
    texts.length !== 1 ||
    text === undefined ||
    !text.file_backed ||
    text.compressed
  )
    malformed("a unique file-backed .text section is required");
  verifySection(container, text);
  let remainingNames = NAME_BYTES;
  let remainingOutput = FUNCTION_BYTES - facts.count * 256;
  const entries: GoFunctionEntry[] = [];
  for (let index = 0; index < facts.count; index++) {
    if (index % ROWS_PER_BATCH === 0) {
      if (index !== 0) await options?.pause?.();
      options?.checkActive?.();
    }
    const row = facts.functions + index * 8;
    const entry = reader.u32(row);
    if (entry >= reader.u32(row + 8))
      malformed("function entry offsets are not strictly increasing");
    if (entry >= text.size)
      malformed("function entry is outside the mapped .text section");
    const data = facts.functions + reader.u32(row + 4);
    if (
      data < facts.tableEnd ||
      data > bytes.length - 8 ||
      reader.u32(data) !== entry
    )
      malformed(
        "function record is outside its data span or contradicts its table entry",
      );
    const name = facts.names + reader.u32(data + 4);
    if (name >= facts.namesEnd)
      malformed("function name offset leaves the name table");
    const limit = Math.min(facts.namesEnd, name + remainingNames + 1);
    const length = bytes.subarray(name, limit).indexOf(0);
    if (length < 0) {
      if (limit < facts.namesEnd) throw nameSearchLimit(NAME_BYTES + 1);
      malformed("function name is unterminated");
    }
    if (length === 0) malformed("function name is empty");
    remainingNames -= length + 1;
    remainingOutput -= length * 6;
    if (remainingNames < 0) throw nameSearchLimit(NAME_BYTES - remainingNames);
    if (remainingOutput < 0)
      throw representationLimit(
        "Go function names exceed representation admission capacity",
        FUNCTION_BYTES - remainingOutput,
      );
    const address = text.address + BigInt(entry);
    if (address > 0xffff_ffff_ffff_ffffn)
      malformed("function address overflows 64 bits");
    const fileOffset = mappedFileOffset(
      container.mappings,
      address,
      1,
      container.zero_fills,
    );
    if (fileOffset !== text.offset + entry)
      malformed("function entry disagrees with its .text section file offset");
    const decodedName = decodeUtf8PreservingBomOrNull(
      bytes.subarray(name, name + length),
    );
    if (decodedName === null)
      malformed("function name contains malformed UTF-8");
    entries.push({
      name: decodedName,
      entry_address: `0x${address.toString(16)}`,
      file_offset: fileOffset,
      table_row_offset: section.offset + row,
      function_data_offset: section.offset + data,
      name_location: { offset: section.offset + name, bytes: length },
    });
  }
  return {
    state: "complete",
    layout: "go1.20-pclntab",
    table: { offset: section.offset, bytes: section.size },
    text_start: `0x${text.address.toString(16)}`,
    declared_text_start: `0x${facts.textStart.toString(16)}`,
    text_start_source: ".text-section",
    entries,
  };
};
