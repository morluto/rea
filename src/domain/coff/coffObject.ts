import { readCoffFileHeaderFields } from "../peCoffHeader.js";
import { readCoffSectionHeaderFields } from "../peSectionHeader.js";
import { BinaryReader } from "../binaryContainer.js";
import type {
  CoffAux,
  CoffSection,
  CoffStoredName,
  CoffSymbol,
} from "../native/coffObject.js";
import { jsonControlEscapeLength } from "../jsonStringByteLength.js";
import { decodeUtf8PreservingBomOrNull, isStrictUtf8 } from "../strictUtf8.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../parseFailure.js";

export const COFF_FORMAT = "coff";
export const COFF_HEADER_BYTES = 20;
export const COFF_SECTION_HEADER_BYTES = 40;
export const COFF_SYMBOL_BYTES = 18;
export const COFF_RELOCATION_BYTES = 10;
export const COFF_LINE_NUMBER_BYTES = 6;
export const COFF_STRING_TABLE_SIZE_BYTES = 4;

const BIG_OBJECT_CLASS_ID = Buffer.from([
  0xc7, 0xa1, 0xba, 0xd1, 0xee, 0xba, 0xa9, 0x4b, 0xaf, 0x20, 0xfa, 0xf6, 0x6a,
  0xa4, 0xdc, 0xb8,
]);
const ANONYMOUS_OBJECT_SIGNATURE = 0xffff;
const SECTION_LNK_COMDAT = 0x1000;
const SECTION_LNK_NRELOC_OVFL = 0x0100_0000;
const SECTION_ALIGN_MASK = 0x00f0_0000;
const SECTION_ALIGN_SHIFT = 20;
const SYMBOL_CLASS_STATIC = 3;
const SYMBOL_CLASS_FILE = 103;
const SYMBOL_CLASS_WEAK_EXTERNAL = 105;
const DERIVED_TYPE_FUNCTION = 2;

const RELOCATIONS_I386: ReadonlyMap<number, string> = new Map([
  [0x0, "IMAGE_REL_I386_ABSOLUTE"],
  [0x1, "IMAGE_REL_I386_DIR16"],
  [0x2, "IMAGE_REL_I386_REL16"],
  [0x6, "IMAGE_REL_I386_DIR32"],
  [0x7, "IMAGE_REL_I386_DIR32NB"],
  [0x9, "IMAGE_REL_I386_SEG12"],
  [0xa, "IMAGE_REL_I386_SECTION"],
  [0xb, "IMAGE_REL_I386_SECREL"],
  [0xc, "IMAGE_REL_I386_TOKEN"],
  [0xd, "IMAGE_REL_I386_SECREL7"],
  [0x14, "IMAGE_REL_I386_REL32"],
]);

const RELOCATIONS_AMD64: ReadonlyMap<number, string> = new Map(
  [
    "ABSOLUTE",
    "ADDR64",
    "ADDR32",
    "ADDR32NB",
    "REL32",
    "REL32_1",
    "REL32_2",
    "REL32_3",
    "REL32_4",
    "REL32_5",
    "SECTION",
    "SECREL",
    "SECREL7",
    "TOKEN",
    "SREL32",
    "PAIR",
    "SSPAN32",
  ].map((name, type) => [type, `IMAGE_REL_AMD64_${name}`]),
);

const RELOCATIONS_ARM: ReadonlyMap<number, string> = new Map([
  [0x0, "IMAGE_REL_ARM_ABSOLUTE"],
  [0x1, "IMAGE_REL_ARM_ADDR32"],
  [0x2, "IMAGE_REL_ARM_ADDR32NB"],
  [0x3, "IMAGE_REL_ARM_BRANCH24"],
  [0x4, "IMAGE_REL_ARM_BRANCH11"],
  [0x5, "IMAGE_REL_ARM_TOKEN"],
  [0x8, "IMAGE_REL_ARM_BLX24"],
  [0x9, "IMAGE_REL_ARM_BLX11"],
  [0xa, "IMAGE_REL_ARM_REL32"],
  [0xe, "IMAGE_REL_ARM_SECTION"],
  [0xf, "IMAGE_REL_ARM_SECREL"],
  [0x10, "IMAGE_REL_ARM_MOV32A"],
  [0x11, "IMAGE_REL_ARM_MOV32T"],
  [0x12, "IMAGE_REL_ARM_BRANCH20T"],
  [0x14, "IMAGE_REL_ARM_BRANCH24T"],
  [0x15, "IMAGE_REL_ARM_BLX23T"],
  [0x16, "IMAGE_REL_ARM_PAIR"],
]);

const RELOCATIONS_ARM64: ReadonlyMap<number, string> = new Map(
  [
    "ABSOLUTE",
    "ADDR32",
    "ADDR32NB",
    "BRANCH26",
    "PAGEBASE_REL21",
    "REL21",
    "PAGEOFFSET_12A",
    "PAGEOFFSET_12L",
    "SECREL",
    "SECREL_LOW12A",
    "SECREL_HIGH12A",
    "SECREL_LOW12L",
    "TOKEN",
    "SECTION",
    "ADDR64",
    "BRANCH19",
    "BRANCH14",
    "REL32",
  ].map((name, type) => [type, `IMAGE_REL_ARM64_${name}`]),
);

interface MachineFacts {
  readonly name: string;
  readonly relocations: ReadonlyMap<number, string>;
  readonly symbolless?: ReadonlySet<number>;
}

const NO_RELOCATIONS: ReadonlyMap<number, string> = new Map();

const SYMBOLLESS_IA64: ReadonlySet<number> = new Set([0x0, 0x1f]);
const SYMBOLLESS_POWERPC: ReadonlySet<number> = new Set([0x0, 0x12]);
const SYMBOLLESS_MIPS: ReadonlySet<number> = new Set([0x0, 0x25]);
const SYMBOLLESS_SUPERH: ReadonlySet<number> = new Set([0x0, 0x18]);

export const COFF_MACHINES: ReadonlyMap<number, MachineFacts> = new Map([
  [0x14c, { name: "i386", relocations: RELOCATIONS_I386 }],
  [0x8664, { name: "amd64", relocations: RELOCATIONS_AMD64 }],
  [0x1c0, { name: "arm", relocations: RELOCATIONS_ARM }],
  [0x1c2, { name: "thumb", relocations: RELOCATIONS_ARM }],
  [0x1c4, { name: "armnt", relocations: RELOCATIONS_ARM }],
  [0xaa64, { name: "arm64", relocations: RELOCATIONS_ARM64 }],
  [0xa641, { name: "arm64ec", relocations: RELOCATIONS_ARM64 }],
  [0xa64e, { name: "arm64x", relocations: RELOCATIONS_ARM64 }],
  [
    0x200,
    { name: "ia64", relocations: NO_RELOCATIONS, symbolless: SYMBOLLESS_IA64 },
  ],
  [
    0x1f0,
    {
      name: "powerpc",
      relocations: NO_RELOCATIONS,
      symbolless: SYMBOLLESS_POWERPC,
    },
  ],
  [
    0x1f1,
    {
      name: "powerpcfp",
      relocations: NO_RELOCATIONS,
      symbolless: SYMBOLLESS_POWERPC,
    },
  ],
  [
    0x166,
    { name: "r4000", relocations: NO_RELOCATIONS, symbolless: SYMBOLLESS_MIPS },
  ],
  [
    0x1a2,
    { name: "sh3", relocations: NO_RELOCATIONS, symbolless: SYMBOLLESS_SUPERH },
  ],
  [
    0x1a6,
    { name: "sh4", relocations: NO_RELOCATIONS, symbolless: SYMBOLLESS_SUPERH },
  ],
  [0x5032, { name: "riscv32", relocations: NO_RELOCATIONS }],
  [0x5064, { name: "riscv64", relocations: NO_RELOCATIONS }],
]);

const LONG_SECTION_NAME = /^\/([0-9]{1,7})$/u;
const UNINITIALIZED_DATA = 0x80;
const SECTION_TYPE_NO_PAD = 0x8;
const FIRST_SPECIAL_SECTION_NUMBER = 0xfffe;

const FILE_FLAGS: readonly (readonly [number, string])[] = [
  [0x0001, "relocs_stripped"],
  [0x0002, "executable_image"],
  [0x0004, "line_nums_stripped"],
  [0x0008, "local_syms_stripped"],
  [0x0020, "large_address_aware"],
  [0x0100, "32bit_machine"],
  [0x0200, "debug_stripped"],
  [0x2000, "dll"],
];

const SECTION_FLAGS: readonly (readonly [number, string])[] = [
  [0x0000_0008, "type_no_pad"],
  [0x0000_0020, "cnt_code"],
  [0x0000_0040, "cnt_initialized_data"],
  [0x0000_0080, "cnt_uninitialized_data"],
  [0x0000_0200, "lnk_info"],
  [0x0000_0800, "lnk_remove"],
  [0x0000_1000, "lnk_comdat"],
  [0x0000_8000, "gprel"],
  [0x0100_0000, "lnk_nreloc_ovfl"],
  [0x0200_0000, "mem_discardable"],
  [0x0400_0000, "mem_not_cached"],
  [0x0800_0000, "mem_not_paged"],
  [0x1000_0000, "mem_shared"],
  [0x2000_0000, "mem_execute"],
  [0x4000_0000, "mem_read"],
  [0x8000_0000, "mem_write"],
];

const STORAGE_CLASSES: ReadonlyMap<number, string> = new Map([
  [0, "null"],
  [1, "automatic"],
  [2, "external"],
  [3, "static"],
  [4, "register"],
  [5, "external_def"],
  [6, "label"],
  [7, "undefined_label"],
  [8, "member_of_struct"],
  [9, "argument"],
  [10, "struct_tag"],
  [11, "member_of_union"],
  [12, "union_tag"],
  [13, "type_definition"],
  [14, "undefined_static"],
  [15, "enum_tag"],
  [16, "member_of_enum"],
  [17, "register_param"],
  [18, "bit_field"],
  [100, "block"],
  [101, "function"],
  [102, "end_of_struct"],
  [103, "file"],
  [104, "section"],
  [105, "weak_external"],
  [107, "clr_token"],
  [255, "end_of_function"],
]);

const COMDAT_SELECTIONS: ReadonlyMap<number, string> = new Map([
  [1, "no_duplicates"],
  [2, "any"],
  [3, "same_size"],
  [4, "exact_match"],
  [5, "associative"],
  [6, "largest"],
  [7, "newest"],
]);

const WEAK_EXTERNAL_CHARACTERISTICS: ReadonlyMap<number, string> = new Map([
  [1, "no_library"],
  [2, "library"],
  [3, "alias"],
]);

export interface CoffHeader {
  readonly machine: number;
  readonly sectionCount: number;
  readonly timestamp: number;
  readonly symbolTableOffset: number;
  readonly symbolCount: number;
  readonly optionalHeaderBytes: number;
  readonly characteristics: number;
}

export interface CoffSectionHeader {
  readonly index: number;
  readonly nameField: Buffer;
  readonly virtualSize: number;
  readonly rawDataSize: number;
  readonly rawDataOffset: number;
  readonly relocationOffset: number;
  readonly lineNumberOffset: number;
  readonly relocationCount: number;
  readonly lineNumberCount: number;
  readonly characteristics: number;
}

const READERS = new WeakMap<Buffer, BinaryReader>();

export const coffReader = (bytes: Buffer): BinaryReader => {
  const cached = READERS.get(bytes);
  if (cached !== undefined) return cached;
  const reader = new BinaryReader(bytes, true, COFF_FORMAT);
  READERS.set(bytes, reader);
  return reader;
};

export const coffRelocationIgnoresSymbol = (
  machine: number,
  type: number,
): boolean => {
  const name = coffRelocationName(machine, type);
  return (
    name?.endsWith("_PAIR") === true ||
    name?.endsWith("_ABSOLUTE") === true ||
    COFF_MACHINES.get(machine)?.symbolless?.has(type) === true
  );
};

export const coffMachineFacts = (machine: number) => COFF_MACHINES.get(machine);

export const coffFlagNames = (
  value: number,
  table: readonly (readonly [number, string])[],
): string[] =>
  table.filter(([bit]) => (value & bit) !== 0).map(([, name]) => name);

export const coffCharacteristicFlags = (value: number): string[] =>
  coffFlagNames(value, FILE_FLAGS);

export const coffSectionFlags = (value: number): string[] =>
  coffFlagNames(value, SECTION_FLAGS);

export const coffRelocationName = (
  machine: number,
  type: number,
): string | null => COFF_MACHINES.get(machine)?.relocations.get(type) ?? null;

export const coffStorageClassName = (value: number): string | null =>
  STORAGE_CLASSES.get(value) ?? null;

export const coffSectionAlignment = (
  characteristics: number,
): number | null => {
  const encoded =
    (characteristics & SECTION_ALIGN_MASK) >>> SECTION_ALIGN_SHIFT;
  if (encoded === 0)
    return (characteristics & SECTION_TYPE_NO_PAD) !== 0 ? 1 : null;
  return encoded > 14 ? null : 1 << (encoded - 1);
};

export const hasComdatFlag = (characteristics: number): boolean =>
  (characteristics & SECTION_LNK_COMDAT) !== 0;

export const hasRelocationOverflowFlag = (characteristics: number): boolean =>
  (characteristics & SECTION_LNK_NRELOC_OVFL) !== 0;

export const decodeCoffHeader = (
  prefix: Buffer,
  fileSize: number,
): CoffHeader => {
  if (fileSize < COFF_HEADER_BYTES || prefix.length < COFF_HEADER_BYTES)
    throw truncatedInput(
      COFF_FORMAT,
      `COFF header needs ${String(COFF_HEADER_BYTES)} bytes, found ${String(fileSize)}`,
      {
        offset: 0,
        field: "header",
        extent: {
          availableBytes: fileSize,
          requiredBytes: COFF_HEADER_BYTES,
        },
      },
    );
  const fields = readCoffFileHeaderFields(coffReader(prefix));
  const { machine, sectionCount } = fields;
  if (machine === 0 && sectionCount === ANONYMOUS_OBJECT_SIGNATURE) {
    const bigObject =
      prefix.length >= 32 &&
      prefix.subarray(12, 28).equals(BIG_OBJECT_CLASS_ID);
    throw unsupportedInput(
      COFF_FORMAT,
      bigObject
        ? "Big-object COFF files (/bigobj, ANON_OBJECT_HEADER_BIGOBJ) use a different header and 20-byte symbols, and are not decoded"
        : "Anonymous object and import-library member headers (ANON_OBJECT_HEADER) are not COFF objects with sections, and are not decoded",
      { offset: 0, field: "machine", undecodedContent: true },
    );
  }
  if (!COFF_MACHINES.has(machine))
    throw unsupportedInput(
      COFF_FORMAT,
      `COFF machine 0x${machine.toString(16)} is not a supported object-file machine`,
      { offset: 0, field: "machine", undecodedContent: true },
    );
  return {
    machine,
    sectionCount,
    timestamp: coffReader(prefix).u32(4),
    symbolTableOffset: fields.symbolTableOffset,
    symbolCount: fields.symbolCount,
    optionalHeaderBytes: fields.optionalHeaderSize,
    characteristics: fields.characteristics,
  };
};

export const decodeSectionHeader = (
  table: Buffer,
  index: number,
): CoffSectionHeader => {
  const base = (index - 1) * COFF_SECTION_HEADER_BYTES;
  const fields = readCoffSectionHeaderFields(coffReader(table), base);
  return {
    index,
    nameField: table.subarray(base, base + 8),
    virtualSize: fields.virtualSize,
    rawDataSize: fields.rawDataSize,
    rawDataOffset: fields.rawDataOffset,
    relocationOffset: fields.relocationOffset,
    lineNumberOffset: fields.lineNumberOffset,
    relocationCount: fields.relocationCount,
    lineNumberCount: fields.lineNumberCount,
    characteristics: fields.characteristics,
  };
};

export interface CoffRange {
  readonly offset: number;
  readonly length: number;
  readonly label: string;
}

export const requireTablePointers = (section: CoffSectionHeader): void => {
  if (
    section.rawDataSize > 0 &&
    section.rawDataOffset === 0 &&
    (section.characteristics & UNINITIALIZED_DATA) === 0
  )
    throw malformedInput(
      COFF_FORMAT,
      `COFF section ${String(section.index)} holds ${String(section.rawDataSize)} initialized bytes but its raw data pointer is zero`,
      { field: "raw data pointer" },
    );
  const missing =
    section.relocationCount > 0 && section.relocationOffset === 0
      ? { field: "relocation pointer", count: section.relocationCount }
      : section.lineNumberCount > 0 && section.lineNumberOffset === 0
        ? { field: "line number pointer", count: section.lineNumberCount }
        : undefined;
  if (missing !== undefined)
    throw malformedInput(
      COFF_FORMAT,
      `COFF section ${String(section.index)} counts ${String(missing.count)} records but its ${missing.field} is zero`,
      { field: missing.field },
    );
};

export const sectionRanges = (
  section: CoffSectionHeader,
  relocationCount: number,
): CoffRange[] => {
  const owner = `section ${String(section.index)}`;
  const ranges: CoffRange[] = [];
  if (section.rawDataOffset > 0 && section.rawDataSize > 0)
    ranges.push({
      offset: section.rawDataOffset,
      length: section.rawDataSize,
      label: `${owner} raw data`,
    });
  if (section.relocationOffset > 0 && relocationCount > 0)
    ranges.push({
      offset: section.relocationOffset,
      length: relocationCount * COFF_RELOCATION_BYTES,
      label: `${owner} relocations`,
    });
  if (section.lineNumberOffset > 0 && section.lineNumberCount > 0)
    ranges.push({
      offset: section.lineNumberOffset,
      length: section.lineNumberCount * COFF_LINE_NUMBER_BYTES,
      label: `${owner} line numbers`,
    });
  return ranges;
};

export const requireDisjointRanges = (
  ranges: readonly CoffRange[],
  fileSize: number,
): void => {
  const ordered = ranges.toSorted((left, right) => left.offset - right.offset);
  let previous: CoffRange | undefined;
  for (const range of ordered) {
    if (range.offset + range.length > fileSize)
      throw truncatedInput(
        COFF_FORMAT,
        `COFF ${range.label} ends at offset ${String(range.offset + range.length)}, past the ${String(fileSize)}-byte file`,
        {
          offset: range.offset,
          field: range.label,
          extent: {
            availableBytes: Math.max(0, fileSize - range.offset),
            requiredBytes: range.length,
          },
        },
      );
    if (
      previous !== undefined &&
      range.offset < previous.offset + previous.length
    )
      throw malformedInput(
        COFF_FORMAT,
        `COFF ${range.label} at offset ${String(range.offset)} overlaps ${previous.label}`,
        { offset: range.offset, field: range.label },
      );
    previous = range;
  }
};

export const storedCoffName = (bytes: Uint8Array): CoffStoredName => {
  const text = decodeUtf8PreservingBomOrNull(bytes);
  return text === null
    ? { text, bytes_hex: Buffer.from(bytes).toString("hex") }
    : { text };
};

export const terminatedLength = (bytes: Buffer): number => {
  const end = bytes.indexOf(0);
  return end === -1 ? bytes.length : end;
};

export type SymbolNameRef =
  | { readonly kind: "short"; readonly bytes: Buffer }
  | { readonly kind: "table"; readonly offset: number };

export const symbolNameRef = (field: Buffer): SymbolNameRef => {
  const reader = coffReader(field);
  return reader.u32(0) === 0
    ? { kind: "table", offset: reader.u32(4) }
    : { kind: "short", bytes: field.subarray(0, terminatedLength(field)) };
};

export interface SectionNameRef {
  readonly inline: Buffer | null;
  readonly tableOffset: number | null;
}

export const sectionNameRef = (field: Buffer): SectionNameRef => {
  const inline = field.subarray(0, terminatedLength(field));
  const slash = LONG_SECTION_NAME.exec(inline.toString("latin1"));
  return slash === null
    ? { inline, tableOffset: null }
    : { inline: null, tableOffset: Number(slash[1]) };
};

export interface PrimarySymbol {
  readonly nameField: Buffer;
  readonly value: number;
  readonly sectionNumber: number;
  readonly type: number;
  readonly storageClass: number;
  readonly auxCount: number;
}

const sectionNumber = (stored: number): number =>
  stored >= FIRST_SPECIAL_SECTION_NUMBER ? stored - 0x10000 : stored;

export const decodePrimarySymbol = (slot: Buffer): PrimarySymbol => {
  const reader = coffReader(slot);
  return {
    nameField: slot.subarray(0, 8),
    value: reader.u32(8),
    sectionNumber: sectionNumber(reader.u16(12)),
    type: reader.u16(14),
    storageClass: reader.u8(16),
    auxCount: reader.u8(17),
  };
};

export const comdatSelectionName = (selection: number): string | null =>
  COMDAT_SELECTIONS.get(selection) ?? null;

export interface SectionDefinition {
  readonly length: number;
  readonly relocationCount: number;
  readonly lineNumberCount: number;
  readonly checksum: number;
  readonly number: number;
  readonly selection: number;
}

export const isSectionDefinition = (symbol: PrimarySymbol): boolean =>
  symbol.storageClass === SYMBOL_CLASS_STATIC &&
  symbol.sectionNumber > 0 &&
  symbol.auxCount >= 1 &&
  (symbol.type & 0xffff) === 0;

export const decodeSectionDefinition = (aux: Buffer): SectionDefinition => {
  const reader = coffReader(aux);
  return {
    length: reader.u32(0),
    relocationCount: reader.u16(4),
    lineNumberCount: reader.u16(6),
    checksum: reader.u32(8),
    number: reader.u16(12),
    selection: reader.u8(14),
  };
};

export const comdatFor = (
  section: Pick<CoffSection, "characteristics">,
  definition: SectionDefinition | undefined,
): CoffSection["comdat"] =>
  definition === undefined || !hasComdatFlag(section.characteristics)
    ? null
    : {
        selection: definition.selection,
        selection_name: comdatSelectionName(definition.selection),
        associated_section:
          definition.selection === 5 ? definition.number : null,
        checksum: definition.checksum,
      };

const derivedType = (symbol: PrimarySymbol): number =>
  (symbol.type >>> 4) & 0x3;

export const decodeAux = (
  primary: PrimarySymbol,
  slots: readonly Buffer[],
  store: (bytes: Uint8Array) => CoffStoredName,
): CoffAux[] => {
  const [first] = slots;
  if (first === undefined) return [];
  if (primary.storageClass === SYMBOL_CLASS_FILE) {
    const joined = Buffer.concat(slots);
    return [
      {
        kind: "file",
        name: store(joined.subarray(0, terminatedLength(joined))),
      },
    ];
  }
  if (isSectionDefinition(primary)) {
    const definition = decodeSectionDefinition(first);
    return [
      {
        kind: "section_definition",
        length: definition.length,
        relocation_count: definition.relocationCount,
        line_number_count: definition.lineNumberCount,
        checksum: definition.checksum,
        number: definition.number,
        selection: definition.selection,
        selection_name: comdatSelectionName(definition.selection),
      },
      ...slots.slice(1).map(rawAux),
    ];
  }
  const reader = coffReader(first);
  if (primary.storageClass === SYMBOL_CLASS_WEAK_EXTERNAL)
    return [
      {
        kind: "weak_external",
        tag_index: reader.u32(0),
        characteristics: reader.u32(4),
        characteristics_name:
          WEAK_EXTERNAL_CHARACTERISTICS.get(reader.u32(4)) ?? null,
      },
      ...slots.slice(1).map(rawAux),
    ];
  if (
    primary.sectionNumber > 0 &&
    derivedType(primary) === DERIVED_TYPE_FUNCTION
  )
    return [
      {
        kind: "function_definition",
        tag_index: reader.u32(0),
        total_size: reader.u32(4),
        line_number_offset: reader.u32(8),
        next_function_index: reader.u32(12),
      },
      ...slots.slice(1).map(rawAux),
    ];
  return slots.map(rawAux);
};

const rawAux = (slot: Buffer): CoffAux => ({
  kind: "raw",
  bytes_hex: slot.toString("hex"),
});

export const symbolRow = (
  index: number,
  primary: PrimarySymbol,
  name: CoffStoredName,
  aux: CoffAux[],
): CoffSymbol => ({
  index,
  name,
  value: primary.value,
  section_number: primary.sectionNumber,
  storage_class: primary.storageClass,
  storage_class_name: coffStorageClassName(primary.storageClass),
  base_type: primary.type & 0xf,
  derived_type: derivedType(primary),
  is_function: derivedType(primary) === DERIVED_TYPE_FUNCTION,
  aux_count: primary.auxCount,
  aux,
});

const JSON_ESCAPED_QUOTE_BYTES = 2;

export const storedNameBytes = (bytes: Uint8Array): number => {
  if (!isStrictUtf8(bytes)) return bytes.length * 2;
  let size = 0;
  for (const byte of bytes)
    size +=
      byte < 0x20
        ? jsonControlEscapeLength(byte)
        : byte === 0x22 || byte === 0x5c
          ? JSON_ESCAPED_QUOTE_BYTES
          : 1;
  return size;
};
