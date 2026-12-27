import { hexLiteral as hex } from "../../domain/hexLiteral.js";

import {
  assertArtifactReadActive,
  readAdmittedRange,
  type StableArtifactHandle,
} from "../../resources/index.js";
import {
  BinaryFormatFailure,
  BinaryReader,
  BinaryResourceFailure,
  createFileMappingIndex,
} from "../../domain/binaryContainer.js";
import {
  peDeclaredFileMappings,
  readPeImageFromReader,
  type PeImage,
} from "../../domain/native/peImage.js";
import { peSectionVirtualExtent } from "../../domain/peSectionHeader.js";
import {
  MAX_PE_UNWIND_CHAIN_DEPTH,
  PE_ARM64_RUNTIME_FUNCTION_BYTES,
  PE_UNWIND_LIMITATIONS,
  PE_X64_RUNTIME_FUNCTION_BYTES as ENTRY_BYTES,
  type InspectPeUnwindRangesInput,
  type PeUnwindEntry,
  type PeUnwindRanges,
} from "../../domain/native/peUnwindRanges.js";
import { partitionPoint } from "../../kernel/partitionPoint.js";
import { decodeArm64UnwindEntries } from "./PeArm64UnwindEntries.js";
import {
  countAndPage,
  entriesByUnwindTarget,
  entryState,
  issueBit,
  KIND_CHAINED,
  KIND_PRIMARY,
  KIND_UNKNOWN,
  rangeIssues,
  windowedReader,
  yieldBetweenEntries,
  type UnwindEntries,
  type UnwindSource,
} from "./PeUnwindTable.js";

const EXCEPTION_DIRECTORY = 3;
const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const IMAGE_FILE_MACHINE_ARM64 = 0xaa64;
const UNW_FLAG_EHANDLER = 0x1;
const UNW_FLAG_UHANDLER = 0x2;
const UNW_FLAG_CHAININFO = 0x4;
const RUNTIME_FUNCTION_INDIRECT = 0x1;
const UNWIND_HEADER_BYTES = 4;
export const PE_UNWIND_ENTRY_LIMIT = "entries";

const sectionNameAt = (image: PeImage, rva: number): string | null => {
  for (const section of image.sections) {
    const span = peSectionVirtualExtent(section.virtual_size, section.raw_size);
    if (rva >= section.virtual_address && rva < section.virtual_address + span)
      return section.name;
  }
  return null;
};

interface Table {
  readonly count: number;
  readonly begin: Uint32Array;
  readonly end: Uint32Array;
  readonly unwind: Uint32Array;
  readonly kind: Uint8Array;
  readonly version: Int8Array;
  readonly flags: Int8Array;
  readonly codes: Int16Array;
  readonly hasParent: Uint8Array;
  readonly parentBegin: Uint32Array;
  readonly parentEnd: Uint32Array;
  readonly parentUnwind: Uint32Array;
  readonly parentIndex: Int32Array;
  readonly primary: Int32Array;
  readonly issues: Uint16Array;
}

const allocateTable = (count: number): Table => ({
  count,
  begin: new Uint32Array(count),
  end: new Uint32Array(count),
  unwind: new Uint32Array(count),
  kind: new Uint8Array(count),
  version: new Int8Array(count).fill(-1),
  flags: new Int8Array(count).fill(-1),
  codes: new Int16Array(count).fill(-1),
  hasParent: new Uint8Array(count),
  parentBegin: new Uint32Array(count),
  parentEnd: new Uint32Array(count),
  parentUnwind: new Uint32Array(count),
  parentIndex: new Int32Array(count).fill(-1),
  primary: new Int32Array(count).fill(-1),
  issues: new Uint16Array(count),
});

interface UnwindContext extends UnwindSource {
  readonly table: Table;
}

type X64UnwindTable = Table & UnwindEntries;

const isX64UnwindTable = (table: UnwindEntries): table is X64UnwindTable =>
  "flags" in table && "version" in table && "unwind" in table;

const undefinedFlagBits = (
  table: X64UnwindTable,
): {
  readonly entries: number;
  readonly index: number;
  readonly bits: number;
  readonly unwindRva: number;
} => {
  let entries = 0;
  let index = -1;
  let bits = 0;
  let unwindRva = 0;
  for (let at = 0; at < table.count; at++) {
    const flags = table.flags[at]!;
    const version = table.version[at]!;
    if (flags < 0 || (version !== 1 && version !== 2)) continue;
    const unknown =
      flags & ~(UNW_FLAG_EHANDLER | UNW_FLAG_UHANDLER | UNW_FLAG_CHAININFO);
    if (unknown === 0) continue;
    entries++;
    if (index >= 0) continue;
    index = at;
    bits = unknown;
    unwindRva = table.unwind[at]!;
  }
  return { entries, index, bits, unwindRva };
};

const decodeUnwind = async (
  { table, base, lookup, read }: UnwindContext,
  index: number,
): Promise<void> => {
  const rva = table.unwind[index]!;
  const fileOffset = (target: number, bytes: number): number | undefined =>
    lookup.tryOffset(base + BigInt(target), bytes);
  const setParent = (bytes: Buffer): void => {
    const record = new BinaryReader(bytes, true, "pe");
    table.hasParent[index] = 1;
    table.parentBegin[index] = record.u32(0);
    table.parentEnd[index] = record.u32(4);
    table.parentUnwind[index] = record.u32(8);
  };
  const unmapped = (): void => {
    table.kind[index] = KIND_UNKNOWN;
    table.issues[index]! |= issueBit("unwind_unmapped");
  };
  if ((rva & RUNTIME_FUNCTION_INDIRECT) !== 0) {
    const target = (rva & ~RUNTIME_FUNCTION_INDIRECT) >>> 0;
    const offset = fileOffset(target, ENTRY_BYTES);
    const bytes = offset === undefined ? null : await read(offset, ENTRY_BYTES);
    if (bytes === null) return unmapped();
    table.kind[index] = KIND_CHAINED;
    setParent(bytes);
    return;
  }
  const offset = fileOffset(rva, UNWIND_HEADER_BYTES);
  const header =
    offset === undefined ? null : await read(offset, UNWIND_HEADER_BYTES);
  if (offset === undefined || header === null) return unmapped();
  const fields = new BinaryReader(header, true, "pe");
  const version = fields.u8(0) & 0x7;
  const flags = fields.u8(0) >> 3;
  const codes = fields.u8(2);
  table.version[index] = version;
  table.flags[index] = flags;
  table.codes[index] = codes;
  if (version !== 1 && version !== 2) {
    table.kind[index] = KIND_UNKNOWN;
    table.issues[index]! |= issueBit("unwind_version_unknown");
    return;
  }
  const chained = UNWIND_HEADER_BYTES + 2 * ((codes + 1) & ~1);
  if (fileOffset(rva, chained) === undefined) {
    table.kind[index] = KIND_UNKNOWN;
    table.issues[index]! |= issueBit("unwind_codes_unmapped");
    return;
  }
  if ((flags & UNW_FLAG_CHAININFO) === 0) {
    table.kind[index] = KIND_PRIMARY;
    return;
  }
  const parentOffset = fileOffset(rva + chained, ENTRY_BYTES);
  const parent =
    parentOffset === undefined ? null : await read(parentOffset, ENTRY_BYTES);
  if (parent === null) return unmapped();
  table.kind[index] = KIND_CHAINED;
  setParent(parent);
};

const recordOrder = (table: Table): Uint32Array => {
  const order = new Uint32Array(table.count);
  for (let index = 0; index < table.count; index++) order[index] = index;
  order.sort(
    (left, right) =>
      table.begin[left]! - table.begin[right]! ||
      table.end[left]! - table.end[right]! ||
      table.unwind[left]! - table.unwind[right]! ||
      left - right,
  );
  return order;
};

const lowerBound = (
  table: Table,
  order: Uint32Array,
  { begin, end, unwind }: { begin: number; end: number; unwind: number },
): number => {
  return partitionPoint(table.count, (middle) => {
    const at = order[middle]!;
    return (
      table.begin[at]! < begin ||
      (table.begin[at] === begin &&
        (table.end[at]! < end ||
          (table.end[at] === end && table.unwind[at]! < unwind)))
    );
  });
};

const indexOfRecord = (
  table: Table,
  order: Uint32Array,
  index: number,
): number => {
  const begin = table.parentBegin[index]!;
  const end = table.parentEnd[index]!;
  const unwind = table.parentUnwind[index]!;
  const exact = lowerBound(table, order, { begin, end, unwind });
  const candidate = order[exact];
  if (
    candidate !== undefined &&
    table.begin[candidate] === begin &&
    table.end[candidate] === end &&
    table.unwind[candidate] === unwind
  )
    return candidate;
  const first = order[lowerBound(table, order, { begin, end: 0, unwind: 0 })];
  return first !== undefined && table.begin[first] === begin ? -2 : -1;
};

const resolveChain = (table: Table, index: number): void => {
  let current = index;
  let depth = 0;
  while (table.kind[current] === KIND_CHAINED) {
    const next = table.parentIndex[current]!;
    if (next < 0) {
      if (
        current !== index ||
        (table.issues[index]! & issueBit("chain_parent_mismatch")) === 0
      )
        table.issues[index]! |= issueBit("chain_parent_missing");
      return;
    }
    if (++depth > MAX_PE_UNWIND_CHAIN_DEPTH) {
      table.issues[index]! |= issueBit("chain_cycle");
      return;
    }
    current = next;
  }
  if (table.kind[current] === KIND_PRIMARY) table.primary[index] = current;
};

const resolveChains = async (
  table: Table,
  signal: AbortSignal | undefined,
): Promise<void> => {
  const order = recordOrder(table);
  for (let index = 0; index < table.count; index++) {
    await yieldBetweenEntries(index, signal);
    if (table.hasParent[index] !== 1) continue;
    const parent = indexOfRecord(table, order, index);
    if (parent === -2)
      table.issues[index]! |= issueBit("chain_parent_mismatch");
    table.parentIndex[index] = Math.max(parent, -1);
  }
  for (let index = 0; index < table.count; index++) {
    await yieldBetweenEntries(index, signal);
    const kind = table.kind[index]!;
    if (kind === KIND_PRIMARY) table.primary[index] = index;
    else if (kind === KIND_CHAINED) resolveChain(table, index);
  }
};

const flagNames = (flags: number): PeUnwindEntry["unwind_flags"] =>
  flags < 0
    ? null
    : [
        ...((flags & UNW_FLAG_EHANDLER) !== 0 ? (["ehandler"] as const) : []),
        ...((flags & UNW_FLAG_UHANDLER) !== 0 ? (["uhandler"] as const) : []),
        ...((flags & UNW_FLAG_CHAININFO) !== 0 ? (["chaininfo"] as const) : []),
      ];

const entryAt = (table: Table, index: number): PeUnwindEntry => {
  const parentIndex = table.parentIndex[index]!;
  const primary = table.primary[index]!;
  const version = table.version[index]!;
  const codes = table.codes[index]!;
  return {
    index,
    begin_rva: hex(table.begin[index]!),
    end_rva: hex(table.end[index]!),
    unwind_rva: hex(table.unwind[index]!),
    ...entryState(table, index),
    unwind_version: version < 0 ? null : version,
    unwind_flags: flagNames(table.flags[index]!),
    unwind_code_count: codes < 0 ? null : codes,
    parent:
      table.hasParent[index] === 1
        ? {
            begin_rva: hex(table.parentBegin[index]!),
            end_rva: hex(table.parentEnd[index]!),
            unwind_rva: hex(table.parentUnwind[index]!),
            index: parentIndex < 0 ? null : parentIndex,
          }
        : null,
    primary_index: primary < 0 ? null : primary,
  };
};

const emptyReport = (
  image: PeImage,
  artifact: PeUnwindRanges["artifact"],
  input: InspectPeUnwindRangesInput,
  status: "absent" | "unsupported_machine",
): PeUnwindRanges => ({
  artifact,
  format: image.bits === 64 ? "pe32-plus" : "pe32",
  machine: image.pe_machine,
  image_base: hex(image.image_base),
  address_space: "rva",
  exception_directory: {
    status,
    rva: null,
    size: null,
    file_offset: null,
    section: null,
  },
  coverage: {
    status: status === "absent" ? "complete" : "partial",
    total_entries: 0,
    primary_entries: 0,
    chained_entries: 0,
    unknown_entries: 0,
    entries_with_issues: 0,
    trailing_bytes: 0,
    undefined_flag_entries: 0,
  },
  page: {
    kind: input.kind,
    offset: input.offset,
    limit: input.limit,
    returned: 0,
    total: 0,
    next_offset: null,
  },
  entries: [],
  limitations: [
    status === "absent"
      ? PE_UNWIND_LIMITATIONS.absent
      : PE_UNWIND_LIMITATIONS.machine,
  ],
});

const decodeX64UnwindEntries = async (
  source: UnwindSource,
  bytes: Buffer,
  signal: AbortSignal | undefined,
): Promise<UnwindEntries> => {
  const table = allocateTable(Math.floor(bytes.length / ENTRY_BYTES));
  const context: UnwindContext = { ...source, table };
  const reader = new BinaryReader(bytes, true, "pe");
  for (let index = 0; index < table.count; index++) {
    await yieldBetweenEntries(index, signal);
    const at = index * ENTRY_BYTES;
    const begin = reader.u32(at);
    const end = reader.u32(at + 4);
    table.begin[index] = begin;
    table.end[index] = end;
    table.unwind[index] = reader.u32(at + 8);
    table.issues[index] = rangeIssues(
      { begin, end },
      index === 0
        ? undefined
        : { begin: table.begin[index - 1]!, end: table.end[index - 1]! },
    );
  }
  const order = entriesByUnwindTarget(table.unwind, ~RUNTIME_FUNCTION_INDIRECT);
  for (let position = 0; position < table.count; position++) {
    await yieldBetweenEntries(position, signal);
    await decodeUnwind(context, order[position]!);
  }
  assertArtifactReadActive(signal);
  await resolveChains(table, signal);
  return { ...table, entryAt: (index) => entryAt(table, index) };
};

interface UnwindLayout {
  readonly entryBytes: number;
  readonly decode: typeof decodeX64UnwindEntries;
  readonly limitations: readonly string[];
  readonly trailing: string;
}

const LAYOUTS: ReadonlyMap<number, UnwindLayout> = new Map([
  [
    IMAGE_FILE_MACHINE_AMD64,
    {
      entryBytes: ENTRY_BYTES,
      decode: decodeX64UnwindEntries,
      limitations: [PE_UNWIND_LIMITATIONS.codes, PE_UNWIND_LIMITATIONS.leaf],
      trailing: PE_UNWIND_LIMITATIONS.trailing,
    },
  ],
  [
    IMAGE_FILE_MACHINE_ARM64,
    {
      entryBytes: PE_ARM64_RUNTIME_FUNCTION_BYTES,
      decode: decodeArm64UnwindEntries,
      limitations: [
        PE_UNWIND_LIMITATIONS.arm64Codes,
        PE_UNWIND_LIMITATIONS.leaf,
      ],
      trailing: PE_UNWIND_LIMITATIONS.arm64Trailing,
    },
  ],
]);

export const parsePeUnwindRangesFromHandle = async (
  handle: StableArtifactHandle,
  artifact: PeUnwindRanges["artifact"],
  input: InspectPeUnwindRangesInput,
  signal?: AbortSignal,
): Promise<PeUnwindRanges> => {
  assertArtifactReadActive(signal);
  const image = await readPeImageFromReader(handle);
  const directory = image.pe_data_directories[EXCEPTION_DIRECTORY];
  if (
    directory === undefined ||
    (directory.address === 0 && directory.size === 0)
  )
    return emptyReport(image, artifact, input, "absent");
  const layout = LAYOUTS.get(image.pe_machine);
  if (layout === undefined)
    return emptyReport(image, artifact, input, "unsupported_machine");
  if (directory.address === 0 || directory.size === 0)
    throw new BinaryFormatFailure(
      "malformed",
      "PE exception directory declares a zero RVA or size while the other field is nonzero",
      { format: "pe" },
    );
  const base = image.image_base;
  const lookup = createFileMappingIndex(
    peDeclaredFileMappings(image),
    image.zero_fills,
  );
  const directoryOffset = lookup.tryOffset(
    base + BigInt(directory.address),
    directory.size,
  );
  if (directoryOffset === undefined)
    throw new BinaryFormatFailure(
      "malformed",
      `PE exception directory at RVA ${hex(directory.address)} (${String(directory.size)} bytes) is not backed by file bytes`,
      { format: "pe" },
    );
  const count = Math.floor(directory.size / layout.entryBytes);
  if (count > input.max_entries)
    throw new BinaryResourceFailure(
      "structure",
      input.max_entries,
      `PE exception directory declares ${String(count)} entries, above max_entries (${String(input.max_entries)})`,
      PE_UNWIND_ENTRY_LIMIT,
      "entries",
      count,
    );
  const tableBytes = count * layout.entryBytes;
  const bytes =
    tableBytes === 0
      ? Buffer.alloc(0)
      : await readAdmittedRange(
          "PE unwind",
          handle,
          directoryOffset,
          tableBytes,
        );
  const table = await layout.decode(
    { base, lookup, read: windowedReader(handle) },
    bytes,
    signal,
  );
  assertArtifactReadActive(signal);
  const { primary, chained, unknown, withIssues, total, entries } =
    countAndPage(table, input);
  const trailingBytes = directory.size % layout.entryBytes;
  const undefinedFlags =
    image.pe_machine === IMAGE_FILE_MACHINE_AMD64 && isX64UnwindTable(table)
      ? undefinedFlagBits(table)
      : { entries: 0, index: -1, bits: 0, unwindRva: 0 };
  const end = input.offset + entries.length;
  return {
    artifact,
    format: image.bits === 64 ? "pe32-plus" : "pe32",
    machine: image.pe_machine,
    image_base: hex(base),
    address_space: "rva",
    exception_directory: {
      status: "present",
      rva: hex(directory.address),
      size: directory.size,
      file_offset: directoryOffset,
      section: sectionNameAt(image, directory.address),
    },
    coverage: {
      status:
        unknown === 0 && trailingBytes === 0 && undefinedFlags.entries === 0
          ? "complete"
          : "partial",
      total_entries: count,
      primary_entries: primary,
      chained_entries: chained,
      unknown_entries: unknown,
      entries_with_issues: withIssues,
      trailing_bytes: trailingBytes,
      undefined_flag_entries: undefinedFlags.entries,
    },
    page: {
      kind: input.kind,
      offset: input.offset,
      limit: input.limit,
      returned: entries.length,
      total,
      next_offset: end < total ? end : null,
    },
    entries,
    limitations: [
      ...layout.limitations,
      ...(trailingBytes === 0 ? [] : [layout.trailing]),
      ...(undefinedFlags.entries === 0
        ? []
        : [
            `${String(undefinedFlags.entries)} x64 UNWIND_INFO header${undefinedFlags.entries === 1 ? "" : "s"} set flag bits outside ehandler, uhandler and chaininfo; the first at entry ${String(undefinedFlags.index)} (RVA ${hex(undefinedFlags.unwindRva)}) carries ${hex(undefinedFlags.bits)}, and these flag bits were not interpreted.`,
          ]),
    ],
  };
};
