import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import { setImmediate } from "node:timers/promises";

import { LC } from "../../domain/apple/machoLoadCommandCodes.js";
import { readMachoLinkeditDataCommand } from "../../domain/apple/machoLoadCommands.js";
import {
  readMachoImageFromReader,
  type MachoLoadCommandVisit,
} from "../../domain/apple/machoImage.js";
import { requireSelectedNativeImageFromReader } from "../../domain/apple/machoSliceSelection.js";
import {
  readByteSourceSlice,
  type ByteSource,
} from "../../domain/byteSource.js";
import {
  BinaryReader,
  BinaryResourceFailure,
} from "../../domain/binaryContainer.js";
import { firstKeyed, keyedBy } from "../../domain/keyedCollection.js";
import type { MachoSegmentDeclaration } from "../../domain/binaryContainer.js";
import { readLeb128, ULEB64 } from "../../domain/leb128.js";
import {
  MACHO_FUNCTION_STARTS_LIMITATIONS as TEXT,
  machoDataInCodeKind,
  machoFunctionStartsHasIssues,
  type InspectMachoFunctionStartsInput,
  type MachoDataInCode,
  type MachoFunctionStart,
  type MachoFunctionStarts,
} from "../../domain/native/machoFunctionStarts.js";
import {
  indexCoveredRanges,
  indexFileOffsets,
  indexSmallestSections,
  lookupInterval,
  type IntervalIndex,
  type SectionSpan,
} from "./MachoAddressIndex.js";
import { binaryMetadataArchitecture } from "../../domain/binaryMetadataArchitecture.js";
import {
  assertArtifactReadActive,
  type StableArtifactHandle,
} from "../../resources/index.js";

const OPERATION = "inspect_macho_function_starts";
export const MACHO_FUNCTION_STARTS_ENTRY_LIMIT = "entries";
const LINKEDIT_COMMAND_BYTES = 16;
const DATA_ENTRY_BYTES = 8;
const YIELD_EVERY = 4096;
const addressMask = (bits: 32 | 64): bigint => (1n << BigInt(bits)) - 1n;
const CPU_TYPE_ARM = 12;
const VM_PROT_EXECUTE = 4;
const MH_OBJECT = 1;
const NO_ISSUES: MachoFunctionStart["issues"] = Object.freeze([]) as never;

interface LinkeditRange {
  readonly fileOffset: bigint;
  readonly fileSize: bigint;
}

class LinkeditCommandTally {
  count = 0;
  misSized = 0;
  fieldless = 0;
  first: { readonly dataOffset: number; readonly dataSize: number } | null =
    null;
  #ranges = new Uint32Array(16);
  #rangeCount = 0;

  add(
    size: number,
    fields: { readonly dataOffset: number; readonly dataSize: number } | null,
  ): void {
    this.count += 1;
    if (size !== LINKEDIT_COMMAND_BYTES) this.misSized += 1;
    if (fields === null) {
      this.fieldless += 1;
      return;
    }
    if (this.count === 1) this.first = fields;
    if (this.#rangeCount * 2 === this.#ranges.length) {
      const grown = new Uint32Array(this.#ranges.length * 2);
      grown.set(this.#ranges);
      this.#ranges = grown;
    }
    this.#ranges[this.#rangeCount * 2] = fields.dataOffset;
    this.#ranges[this.#rangeCount * 2 + 1] = fields.dataSize;
    this.#rangeCount += 1;
  }

  *ranges(): Generator<readonly [number, number]> {
    for (let index = 0; index < this.#rangeCount; index += 1)
      yield [this.#ranges[index * 2]!, this.#ranges[index * 2 + 1]!];
  }
}

interface StartVisit {
  readonly index: number;
  readonly address: bigint;
  readonly thumb: boolean;
  readonly issues: MachoFunctionStart["issues"];
}

interface WalkResult {
  readonly count: number;
  readonly truncated: boolean;
  readonly overflow: boolean;
  readonly wrapped: boolean;
  readonly outOfText: boolean;
  readonly trailingNonzero: boolean;
  readonly unterminated: boolean;
  readonly stopped: boolean;
}

const absentCommand = {
  status: "absent" as const,
  dataoff: null,
  datasize: null,
  file_offset: null,
  in_linkedit: null,
};

const smallestSection = (
  index: IntervalIndex<SectionSpan | null>,
  address: bigint,
): SectionSpan | null => lookupInterval(index, address) ?? null;

const UINT32_MAX = 0xffffffff;

interface DeclaredBlob {
  readonly dataoff: number;
  readonly datasize: number;
  readonly end: number;
  readonly endFits: boolean;
  readonly available: number;
}

const declaredBlob = (
  sliceSize: number,
  dataoff: number,
  datasize: number,
): DeclaredBlob => {
  const end = dataoff + datasize;
  return {
    dataoff,
    datasize,
    end,
    endFits: end <= UINT32_MAX,
    available:
      dataoff >= sliceSize ? 0 : Math.min(datasize, sliceSize - dataoff),
  };
};

const insideLinkedit = (
  linkedit: LinkeditRange | undefined,
  blob: DeclaredBlob,
): boolean =>
  linkedit !== undefined &&
  blob.endFits &&
  BigInt(blob.dataoff) >= linkedit.fileOffset &&
  BigInt(blob.end) <= linkedit.fileOffset + linkedit.fileSize;

const blobPastSlice = (sliceSize: number, blob: DeclaredBlob): boolean =>
  !blob.endFits || blob.end > sliceSize;

const readDeclaredBlob = (
  source: ByteSource,
  blob: DeclaredBlob,
): Promise<Buffer> =>
  blob.available === 0
    ? Promise.resolve(Buffer.alloc(0))
    : readByteSourceSlice(source, blob.dataoff, blob.available);

interface LoadedTable {
  readonly record: MachoFunctionStarts["function_starts"];
  readonly misSized: number;
  readonly duplicate: number;
  readonly outside: number;
  readonly pastFile: number;
  readonly bytes: Buffer;
  readonly declared: number;
}

const loadTable = async (
  source: ByteSource,
  tally: LinkeditCommandTally,
  sliceFileOffset: number,
  linkedit: LinkeditRange | undefined,
  expectsLinkedit: boolean,
): Promise<LoadedTable> => {
  if (tally.count === 0)
    return {
      record: absentCommand,
      misSized: 0,
      duplicate: 0,
      outside: 0,
      pastFile: 0,
      bytes: Buffer.alloc(0),
      declared: 0,
    };
  const first = tally.first;
  const duplicate = tally.count - 1;
  const misSized = tally.misSized;
  let outside = 0;
  let pastFile = 0;
  for (const [dataOffset, dataSize] of tally.ranges()) {
    const blob = declaredBlob(source.size, dataOffset, dataSize);
    if (expectsLinkedit && !insideLinkedit(linkedit, blob)) outside += 1;
    if (blobPastSlice(source.size, blob)) pastFile += 1;
  }
  if (first === null)
    return {
      record: { ...absentCommand, status: "present" },
      misSized,
      duplicate,
      outside,
      pastFile,
      bytes: Buffer.alloc(0),
      declared: 0,
    };
  const blob = declaredBlob(source.size, first.dataOffset, first.dataSize);
  const bytes = await readDeclaredBlob(source, blob);
  if (!blobPastSlice(source.size, blob) && bytes.length < blob.available)
    pastFile += 1;
  const container = sliceFileOffset + blob.dataoff;
  return {
    record: {
      status: "present",
      dataoff: blob.dataoff,
      datasize: blob.datasize,
      file_offset: container <= UINT32_MAX ? container : null,
      in_linkedit: insideLinkedit(linkedit, blob),
    },
    misSized,
    duplicate,
    outside,
    pastFile,
    bytes,
    declared: blob.datasize,
  };
};

const walkStarts = async (
  table: {
    readonly bytes: Uint8Array;
    readonly textBase: bigint;
    readonly executable: IntervalIndex<boolean>;
    readonly thumbTagged: boolean;
    readonly addressLimit: bigint;
    readonly stopAt: number;
  },
  signal: AbortSignal | undefined,
  visit: (start: StartVisit) => void,
): Promise<WalkResult> => {
  const { bytes, textBase, executable, thumbTagged, addressLimit, stopAt } =
    table;
  let terminated = false;
  let stopped = false;
  let offset = 0;
  let previous: bigint = textBase;
  let count = 0;
  let truncated = false;
  let overflow = false;
  let wrapped = false;
  let outOfText = false;
  let trailingNonzero = false;
  while (offset < bytes.length) {
    if (count > 0 && count % YIELD_EVERY === 0) {
      await setImmediate();
      assertArtifactReadActive(signal);
    }
    const read = readLeb128(bytes, offset, bytes.length, ULEB64);
    if ("failure" in read) {
      truncated = read.failure === "truncated";
      overflow = read.failure === "overflow";
      break;
    }
    offset = read.next;
    if (read.value === 0n) {
      terminated = true;
      for (let index = offset; index < bytes.length; index += 1) {
        if (bytes[index] !== 0) {
          trailingNonzero = true;
          break;
        }
      }
      break;
    }
    const sum: bigint = previous + read.value;
    const tagged: bigint = sum & addressLimit;
    const thumb = thumbTagged && (tagged & 1n) === 1n;
    const address = thumb ? tagged & ~1n : tagged;
    const didWrap = sum > addressLimit;
    const outside = lookupInterval(executable, address) !== true;
    let issues = NO_ISSUES;
    if (didWrap || outside) {
      issues = [];
      if (didWrap) {
        wrapped = true;
        issues.push("wrapped");
      }
      if (outside) {
        outOfText = true;
        issues.push("out_of_text");
      }
    }
    if (count >= stopAt) {
      stopped = true;
      count += 1;
      break;
    }
    visit({ index: count, address, thumb, issues });
    count += 1;
    if (didWrap || outside) break;
    previous = tagged;
  }
  return {
    count,
    truncated,
    overflow,
    wrapped,
    outOfText,
    trailingNonzero,
    unterminated:
      bytes.length > 0 &&
      !terminated &&
      !stopped &&
      !truncated &&
      !overflow &&
      !wrapped &&
      !outOfText,
    stopped,
  };
};

const machHeaderAddress = (
  fileType: number,
  mappings: IntervalIndex<bigint | null>,
): bigint | null => {
  if (fileType === MH_OBJECT) return 0n;
  const delta = lookupInterval(mappings, 0n);
  return delta === undefined || delta === null ? null : delta;
};

type PagedDataInCode = Omit<MachoDataInCode, "owner"> & {
  readonly address: bigint | null;
};

const decodeData = async (
  bytes: Buffer,
  littleEndian: boolean,
  headerAddress: bigint | null,
  segments: IntervalIndex<boolean>,
  sections: IntervalIndex<SectionSpan | null>,
  page: { readonly from: number; readonly to: number },
  signal: AbortSignal | undefined,
): Promise<{
  readonly count: number;
  readonly page: readonly PagedDataInCode[];
  readonly crossings: number;
  readonly unsorted: number;
  readonly unmapped: number;
  readonly zeroLength: number;
}> => {
  const reader = new BinaryReader(bytes, littleEndian, "macho");
  const count = Math.floor(bytes.length / DATA_ENTRY_BYTES);
  const entries: PagedDataInCode[] = [];
  let crossings = 0;
  let unsorted = 0;
  let unmapped = 0;
  let zeroLength = 0;
  let previous: number | null = null;
  for (let index = 0; index < count; index += 1) {
    if (index > 0 && index % YIELD_EVERY === 0) {
      await setImmediate();
      assertArtifactReadActive(signal);
    }
    const at = index * DATA_ENTRY_BYTES;
    const offset = reader.u32(at);
    const length = reader.u16(at + 4);
    const candidate =
      headerAddress === null ? null : headerAddress + BigInt(offset);
    const vmaddr =
      candidate !== null && lookupInterval(segments, candidate) === true
        ? candidate
        : null;
    const outOfOrder = previous !== null && offset <= previous;
    previous = offset;
    const span = vmaddr === null ? null : smallestSection(sections, vmaddr);
    const crosses =
      vmaddr !== null &&
      length !== 0 &&
      (span === null || vmaddr + BigInt(length) > span.address + span.size);
    if (outOfOrder) unsorted += 1;
    if (length === 0) zeroLength += 1;
    if (vmaddr === null) unmapped += 1;
    if (crosses) crossings += 1;
    if (index < page.from || index >= page.to) continue;
    const issues: MachoDataInCode["issues"] = [];
    if (outOfOrder) issues.push("out_of_order");
    if (length === 0) issues.push("zero_length");
    if (vmaddr === null) issues.push("unmapped");
    if (crosses) issues.push("crosses_section");
    entries.push({
      index,
      offset,
      vmaddr: vmaddr === null ? null : hex(vmaddr),
      address: vmaddr,
      length,
      kind: machoDataInCodeKind(reader.u16(at + 6)),
      section: span?.name ?? null,
      issues,
    });
  }
  return { count, page: entries, crossings, unsorted, unmapped, zeroLength };
};

class OwnerResolver {
  readonly #targets: { readonly address: bigint; readonly slot: number }[];
  readonly #owners: MachoDataInCode["owner"][];
  #next = 0;
  #best: MachoDataInCode["owner"] = null;

  constructor(entries: readonly PagedDataInCode[]) {
    this.#owners = entries.map(() => null);
    this.#targets = entries
      .flatMap((entry, slot) =>
        entry.address === null ? [] : [{ address: entry.address, slot }],
      )
      .sort((left, right) =>
        left.address < right.address
          ? -1
          : left.address > right.address
            ? 1
            : 0,
      );
  }

  visit(start: StartVisit): void {
    if (start.issues.includes("wrapped")) return;
    while (
      this.#next < this.#targets.length &&
      this.#targets[this.#next]!.address < start.address
    ) {
      this.#owners[this.#targets[this.#next]!.slot] = this.#best;
      this.#next += 1;
    }
    this.#best = { index: start.index, vmaddr: hex(start.address) };
  }

  finish(): readonly MachoDataInCode["owner"][] {
    for (; this.#next < this.#targets.length; this.#next += 1)
      this.#owners[this.#targets[this.#next]!.slot] = this.#best;
    return this.#owners;
  }
}

const executableSegment = (segment: MachoSegmentDeclaration): boolean =>
  (segment.protection & VM_PROT_EXECUTE) !== 0 && segment.name !== "__PAGEZERO";

const pageRange = (
  included: boolean,
  offset: number,
  limit: number,
): { readonly from: number; readonly to: number } =>
  included ? { from: offset, to: offset + limit } : { from: 0, to: 0 };

const nextOffset = (
  included: boolean,
  offset: number,
  returned: number,
  total: number,
): number | null =>
  included && offset + returned < total ? offset + returned : null;

const entryBudgetFailure = (
  maximum: number,
  required: number | undefined,
): BinaryResourceFailure =>
  new BinaryResourceFailure(
    "structure",
    maximum,
    required === undefined
      ? `Mach-O function starts and data-in-code entries exceed max_entries (${String(maximum)})`
      : `Mach-O function starts and data-in-code entries total ${String(required)}, above max_entries (${String(maximum)})`,
    MACHO_FUNCTION_STARTS_ENTRY_LIMIT,
    "entries",
    required,
  );

export const parseMachoFunctionStartsFromHandle = async (
  handle: StableArtifactHandle,
  artifact: MachoFunctionStarts["artifact"],
  input: InspectMachoFunctionStartsInput,
  signal?: AbortSignal,
): Promise<MachoFunctionStarts> => {
  assertArtifactReadActive(signal);
  const selected = await requireSelectedNativeImageFromReader(
    OPERATION,
    artifact.path,
    handle,
    input.architecture,
  );
  const source = selected.source;
  const startsCommands = new LinkeditCommandTally();
  const dataCommands = new LinkeditCommandTally();
  const image = await readMachoImageFromReader(
    source,
    input.max_structure_bytes,
    ({ command, size, body, littleEndian: little }: MachoLoadCommandVisit) => {
      const tally =
        command === LC.FUNCTION_STARTS
          ? startsCommands
          : command === LC.DATA_IN_CODE
            ? dataCommands
            : undefined;
      tally?.add(size, readMachoLinkeditDataCommand(command, body, little));
    },
  );
  const littleEndian = image.byte_order === "little";
  const segments = keyedBy(image.macho_segments, (segment) => segment.name);
  const linkeditSegment = firstKeyed(
    segments,
    "__LINKEDIT",
    "The first __LINKEDIT segment contains LC_FUNCTION_STARTS and LC_DATA_IN_CODE.",
  );
  const linkedit =
    linkeditSegment === undefined
      ? undefined
      : {
          fileOffset: linkeditSegment.file_offset,
          fileSize: linkeditSegment.file_size,
        };
  const text = firstKeyed(
    segments,
    "__TEXT",
    "The first __TEXT segment anchors LC_FUNCTION_STARTS deltas.",
  );
  const executable = indexCoveredRanges(
    image.macho_segments.filter(executableSegment).map((segment) => ({
      address: segment.address,
      size: segment.memory_size,
    })),
  );
  const expectsLinkedit = image.macho_file_type !== MH_OBJECT;
  const startsTable = await loadTable(
    source,
    startsCommands,
    selected.fileOffset,
    linkedit,
    expectsLinkedit,
  );
  const dataTable = await loadTable(
    source,
    dataCommands,
    selected.fileOffset,
    linkedit,
    expectsLinkedit,
  );
  const sections: SectionSpan[] = [];
  for (const section of image.sections) {
    if (section.format !== "macho") continue;
    sections.push({
      name: section.section_name,
      address: section.address,
      size: section.declared_range.size,
    });
  }
  const missingText =
    startsTable.record.status === "present" &&
    startsTable.declared > 0 &&
    text === undefined
      ? 1
      : 0;
  const headerAddress = machHeaderAddress(
    image.macho_file_type,
    indexFileOffsets(image.mappings),
  );
  const textNotAtHeader =
    missingText === 0 &&
    text !== undefined &&
    startsTable.declared > 0 &&
    headerAddress !== text.address
      ? 1
      : 0;
  const includeStarts = input.kind !== "data";
  const includeData = input.kind !== "starts";
  const sectionIndex = indexSmallestSections(sections);
  const dataCount = Math.floor(dataTable.bytes.length / DATA_ENTRY_BYTES);
  const noStarts = missingText === 1 || startsTable.bytes.length === 0;
  if (dataCount > input.max_entries)
    throw entryBudgetFailure(
      input.max_entries,
      noStarts ? dataCount : undefined,
    );
  const data = await decodeData(
    dataTable.bytes,
    littleEndian,
    headerAddress,
    indexCoveredRanges(
      image.macho_segments
        .filter((segment) => segment.name !== "__PAGEZERO")
        .map((segment) => ({
          address: segment.address,
          size: segment.memory_size,
        })),
    ),
    sectionIndex,
    pageRange(includeData, input.offset, input.limit),
    signal,
  );
  const startRange = pageRange(includeStarts, input.offset, input.limit);
  const startPage: MachoFunctionStart[] = [];
  const owners = new OwnerResolver(data.page);
  const thumbTagged = image.macho_cpu_type === CPU_TYPE_ARM;
  const decoded =
    missingText === 1
      ? {
          count: 0,
          truncated: false,
          overflow: false,
          wrapped: false,
          outOfText: false,
          trailingNonzero: false,
          unterminated: false,
          stopped: false,
        }
      : await walkStarts(
          {
            bytes: startsTable.bytes,
            textBase: text?.address ?? 0n,
            executable,
            thumbTagged,
            addressLimit: addressMask(image.bits),
            stopAt: input.max_entries - data.count,
          },
          signal,
          (start) => {
            owners.visit(start);
            if (start.index < startRange.from || start.index >= startRange.to)
              return;
            startPage.push({
              index: start.index,
              vmaddr: hex(start.address),
              ...(thumbTagged ? { thumb: start.thumb } : {}),
              section:
                smallestSection(sectionIndex, start.address)?.name ?? null,
              issues: [...start.issues],
            });
          },
        );
  if (decoded.stopped) throw entryBudgetFailure(input.max_entries, undefined);
  const resolvedOwners = owners.finish();
  const dataPage: MachoDataInCode[] = data.page.map(
    ({ address: _address, ...entry }, slot) => ({
      ...entry,
      owner: resolvedOwners[slot] ?? null,
    }),
  );
  const coverage = {
    status: "complete" as const,
    total_starts: decoded.count,
    total_data_in_code: data.count,
    duplicate_commands: startsTable.duplicate + dataTable.duplicate,
    mis_sized_commands: startsTable.misSized + dataTable.misSized,
    outside_linkedit: startsTable.outside + dataTable.outside,
    truncated_commands: startsTable.pastFile + dataTable.pastFile,
    uleb_truncated: decoded.truncated ? 1 : 0,
    uleb_overflow: decoded.overflow ? 1 : 0,
    non_monotonic: decoded.wrapped ? 1 : 0,
    out_of_text: decoded.outOfText ? 1 : 0,
    missing_text_anchor: missingText,
    text_not_at_header: textNotAtHeader,
    unterminated_starts: decoded.unterminated ? 1 : 0,
    trailing_nonzero: decoded.trailingNonzero ? 1 : 0,
    data_trailing_bytes: dataTable.bytes.length % DATA_ENTRY_BYTES,
    section_crossings: data.crossings,
    unsorted_data: data.unsorted,
    unmapped_data: data.unmapped,
    zero_length_data: data.zeroLength,
  };
  const partial = machoFunctionStartsHasIssues(coverage);
  const limitations = [
    TEXT.missingStarts,
    TEXT.missingData,
    TEXT.static,
    ...(startsTable.duplicate > 0 ? [TEXT.duplicateStarts] : []),
    ...(dataTable.duplicate > 0 ? [TEXT.duplicateData] : []),
    ...(startsTable.outside > 0 ? [TEXT.outsideStarts] : []),
    ...(dataTable.outside > 0 ? [TEXT.outsideData] : []),
    ...(startsTable.misSized > 0 ? [TEXT.misSizedStarts] : []),
    ...(dataTable.misSized > 0 ? [TEXT.misSizedData] : []),
    ...(decoded.truncated ? [TEXT.ulebTruncated] : []),
    ...(decoded.overflow ? [TEXT.ulebOverflow] : []),
    ...(decoded.wrapped ? [TEXT.wrapped] : []),
    ...(decoded.outOfText ? [TEXT.outOfText] : []),
    ...(missingText === 1 ? [TEXT.missingText] : []),
    ...(textNotAtHeader === 1 ? [TEXT.textNotAtHeader] : []),
    ...(decoded.unterminated ? [TEXT.unterminated] : []),
    ...(decoded.trailingNonzero ? [TEXT.trailing] : []),
    ...(startsTable.pastFile > 0 ? [TEXT.startsPastFile] : []),
    ...(dataTable.pastFile > 0 ? [TEXT.dataPastFile] : []),
    ...(coverage.data_trailing_bytes > 0 ? [TEXT.dataTrailing] : []),
    ...(data.crossings > 0 ? [TEXT.crosses] : []),
    ...(data.unsorted > 0 ? [TEXT.unsorted] : []),
    ...(data.zeroLength > 0 ? [TEXT.zeroLength] : []),
    ...(data.unmapped > 0 ? [TEXT.unmapped] : []),
    ...selected.limitations,
  ];
  const architecture = binaryMetadataArchitecture(image.architecture) ?? null;
  return {
    artifact,
    format: "macho",
    architecture,
    bits: image.bits,
    byte_order: image.byte_order,
    ...(selected.selection === null
      ? {}
      : { selected_slice: selected.selection }),
    function_starts: startsTable.record,
    data_in_code: dataTable.record,
    coverage: { ...coverage, status: partial ? "partial" : "complete" },
    page: {
      kind: input.kind,
      offset: input.offset,
      limit: input.limit,
      returned_starts: startPage.length,
      total_starts: decoded.count,
      next_starts_offset: nextOffset(
        includeStarts,
        input.offset,
        startPage.length,
        decoded.count,
      ),
      returned_data: dataPage.length,
      total_data: data.count,
      next_data_offset: nextOffset(
        includeData,
        input.offset,
        dataPage.length,
        data.count,
      ),
    },
    starts: startPage,
    data_in_code_entries: dataPage,
    limitations,
  };
};
