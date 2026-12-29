import {
  compactUnwindArchitecture,
  MAX_COMPACT_UNWIND_PERSONALITIES,
  type CompactUnwindArchitecture,
} from "../../domain/apple/compactUnwindEncoding.js";
import { readMachoEncryption } from "../../domain/apple/machoEncryptionReader.js";
import { readMachoImageFromReader } from "../../domain/apple/machoImage.js";
import { requireSelectedNativeImageFromReader } from "../../domain/apple/machoSliceSelection.js";
import {
  BinaryFormatFailure,
  BinaryReader,
  requireBinaryTableBudget,
} from "../../domain/binaryContainer.js";
import { binaryMetadataArchitecture } from "../../domain/binaryMetadataArchitecture.js";
import {
  readByteSourceSlice,
  type ByteSource,
} from "../../domain/byteSource.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import { allKeyed, firstKeyed, keyedBy } from "../../domain/keyedCollection.js";
import {
  MACHO_UNWIND_LIMITATIONS as TEXT,
  machoUnwindRangesHasIssues,
  type InspectMachoUnwindRangesInput,
  type MachoUnwindRanges,
} from "../../domain/native/machoUnwindRanges.js";
import {
  assertArtifactReadActive,
  type StableArtifactHandle,
} from "../../resources/index.js";
import { indexCoveredRanges, indexFileOffsets } from "./MachoAddressIndex.js";
import { executableSegment, machHeaderAddress } from "./MachoSegmentFacts.js";
import { readUnwindInfoHeader, readUnwindWords } from "./MachoUnwindInfo.js";
import {
  decodeUnwindTable,
  NO_UNWIND_TABLE,
  type UnwindTable,
} from "./MachoUnwindTable.js";

const OPERATION = "inspect_macho_unwind_ranges";
const UNWIND_SECTION = "__TEXT,__unwind_info";
const EH_FRAME_SECTION = "__TEXT,__eh_frame";
const ADDRESSABLE_COMMON_ENCODINGS = 256;
const UINT32_MAX = 0xffffffff;

type MachoImage = Awaited<ReturnType<typeof readMachoImageFromReader>>;
type MachoSection = Extract<
  MachoImage["sections"][number],
  { format: "macho" }
>;
type UnwindStatus = MachoUnwindRanges["unwind_info"]["status"];

const uint32OrNull = (value: bigint): number | null =>
  value <= BigInt(UINT32_MAX) ? Number(value) : null;

const requirePlaintext = async (
  source: ByteSource,
  offset: number,
  size: number,
): Promise<void> => {
  const encryption = await readMachoEncryption(
    (at, length) => readByteSourceSlice(source, at, length),
    source.size,
    0,
  );
  if (encryption.status !== "parsed") return;
  for (const { status, reason, range } of encryption.slices) {
    if (status === "malformed" || status === "unknown")
      throw new BinaryFormatFailure(
        status === "malformed" ? "malformed" : "unsupported",
        `Mach-O encryption metadata is ${status}${reason === null ? "" : `: ${reason}`}; whether __unwind_info is plaintext is not established`,
        {
          format: "macho",
          field: "LC_ENCRYPTION_INFO",
          offset,
          undecodedContent: true,
        },
      );
    if (
      range?.content === "ciphertext" &&
      range.slice_start < offset + size &&
      range.slice_end > offset
    )
      throw new BinaryFormatFailure(
        "unsupported",
        "__unwind_info lies in an encrypted range of the image; its bytes are ciphertext",
        {
          format: "macho",
          field: "__unwind_info",
          offset,
          undecodedContent: true,
        },
      );
  }
};

const readUnwindSection = async (
  source: ByteSource,
  section: MachoSection,
  littleEndian: boolean,
  structureBytes: number | undefined,
  signal: AbortSignal | undefined,
): Promise<UnwindTable> => {
  const { offset, size } = section.declared_range;
  if (!section.on_disk && size > 0n) {
    const pastEnd = offset + size > BigInt(source.size);
    throw new BinaryFormatFailure(
      pastEnd ? "truncated" : "malformed",
      pastEnd
        ? `__unwind_info at file offset ${String(offset)} (${String(size)} bytes) extends past the ${String(source.size)}-byte image`
        : `__unwind_info at file offset ${String(offset)} (${String(size)} bytes) is outside its segment's file bytes`,
      { format: "macho", field: "__unwind_info" },
    );
  }
  if (!section.file_backed && size > 0n)
    throw new BinaryFormatFailure(
      "malformed",
      `__unwind_info at address ${hex(section.address)} (${String(size)} bytes) is outside its segment's virtual extent`,
      { format: "macho", field: "__unwind_info" },
    );
  requireBinaryTableBudget(size, "__unwind_info", structureBytes);
  const start = Number(offset);
  const bytes = Number(size);
  await requirePlaintext(source, start, bytes);
  const reader = new BinaryReader(
    await readByteSourceSlice(source, start, bytes),
    littleEndian,
    "macho",
  );
  return {
    section: reader,
    header: await readUnwindInfoHeader(reader, signal),
  };
};

const describeHeader = (
  { section, header }: UnwindTable,
  personalityOffsets: readonly number[],
  kind: InspectMachoUnwindRangesInput["kind"],
) => ({
  version: header.version,
  common_encodings: {
    section_offset: header.commonEncodings.offset,
    count: header.commonEncodings.count,
    values:
      kind === "pages"
        ? readUnwindWords(
            section,
            header.commonEncodings,
            ADDRESSABLE_COMMON_ENCODINGS,
          ).map(hex)
        : null,
  },
  personalities: {
    section_offset: header.personalities.offset,
    count: header.personalities.count,
    pointer_offsets: personalityOffsets.map(hex),
  },
  index: {
    section_offset: header.index.offset,
    count: header.index.count,
  },
});

const headerLimitations = (
  header: ReturnType<typeof describeHeader> | typeof NO_HEADER,
): string[] => {
  const limitations: string[] = [];
  const encodings = header.common_encodings;
  if (encodings?.values != null && encodings.values.length < encodings.count)
    limitations.push(
      `unwind_info.common_encodings.values lists the first ${String(encodings.values.length)} of ${String(encodings.count)} entries, because a compressed page names at most ${String(ADDRESSABLE_COMMON_ENCODINGS)} encodings.`,
    );
  const personalities = header.personalities;
  if (
    personalities !== null &&
    personalities.pointer_offsets.length < personalities.count
  )
    limitations.push(
      `unwind_info.personalities.pointer_offsets lists the first ${String(personalities.pointer_offsets.length)} of ${String(personalities.count)} entries, because an encoding's personality index names at most ${String(MAX_COMPACT_UNWIND_PERSONALITIES)}.`,
    );
  return limitations;
};

const NO_HEADER = {
  version: null,
  common_encodings: null,
  personalities: null,
  index: null,
} as const;

interface UnwindImageFacts {
  readonly image: MachoImage;
  readonly unwind: MachoSection | undefined;
  readonly ehFrame: MachoSection | undefined;
  readonly text: MachoImage["macho_segments"][number] | undefined;
  readonly architecture: MachoUnwindRanges["architecture"];
  readonly decodable: CompactUnwindArchitecture | undefined;
  readonly duplicateSections: number;
}

const locateUnwind = (image: MachoImage): UnwindImageFacts => {
  const sections = keyedBy(
    image.sections.flatMap((section) =>
      section.format === "macho" ? [section] : [],
    ),
    (section) => section.name,
  );
  const architecture = binaryMetadataArchitecture(image.architecture) ?? null;
  return {
    image,
    unwind: firstKeyed(
      sections,
      UNWIND_SECTION,
      "The unwinder reads the first __TEXT,__unwind_info section.",
    ),
    ehFrame: firstKeyed(
      sections,
      EH_FRAME_SECTION,
      "DWARF-mode offsets are relative to the first __TEXT,__eh_frame section.",
    ),
    text: firstKeyed(
      keyedBy(image.macho_segments, (segment) => segment.name),
      "__TEXT",
      "The first __TEXT segment anchors image offsets.",
    ),
    architecture,
    decodable: compactUnwindArchitecture(architecture),
    duplicateSections: Math.max(
      0,
      allKeyed(sections, UNWIND_SECTION).length - 1,
    ),
  };
};

const decodeUnwindInfo = async (
  source: ByteSource,
  facts: UnwindImageFacts,
  input: InspectMachoUnwindRangesInput,
  signal: AbortSignal | undefined,
) => {
  const { image, unwind, decodable } = facts;
  const undecoded = (status: UnwindStatus) => ({
    status,
    header: NO_HEADER,
    table: NO_UNWIND_TABLE,
  });
  if (unwind === undefined) return undecoded("absent");
  if (decodable === undefined) return undecoded("unsupported_architecture");
  if (!unwind.on_disk && unwind.segment_mapping === null)
    return undecoded("no_file_bytes");
  const table = await readUnwindSection(
    source,
    unwind,
    image.byte_order === "little",
    input.max_structure_bytes,
    signal,
  );
  const personalityOffsets = readUnwindWords(
    table.section,
    table.header.personalities,
    MAX_COMPACT_UNWIND_PERSONALITIES,
  );
  return {
    status: "present" as const,
    header: describeHeader(table, personalityOffsets, input.kind),
    table: await decodeUnwindTable(
      table,
      {
        architecture: decodable,
        imageBase: facts.text?.address ?? null,
        executable: indexCoveredRanges(
          image.macho_segments.filter(executableSegment).map((segment) => ({
            address: segment.address,
            size: segment.memory_size,
          })),
        ),
        personalityOffsets,
        ehFrameBytes: facts.ehFrame?.declared_range.size ?? 0n,
      },
      input,
      signal,
    ),
  };
};

const anchorDisagrees = ({ image, text }: UnwindImageFacts): boolean =>
  text !== undefined &&
  machHeaderAddress(image.macho_file_type, indexFileOffsets(image.mappings)) !==
    text.address;

const describeCoverage = (
  facts: UnwindImageFacts,
  status: UnwindStatus,
  table: typeof NO_UNWIND_TABLE,
): MachoUnwindRanges["coverage"] => {
  const present = status === "present";
  const coverage = {
    ...table.coverage,
    duplicate_sections: facts.duplicateSections,
    missing_text_anchor: present && facts.text === undefined ? 1 : 0,
    text_not_at_header: present && anchorDisagrees(facts) ? 1 : 0,
  };
  const decoded = present || status === "absent";
  return {
    status:
      decoded && !machoUnwindRangesHasIssues(coverage) ? "complete" : "partial",
    ...coverage,
  };
};

const STATUS_LIMITATIONS: Readonly<Record<UnwindStatus, readonly string[]>> = {
  present: [TEXT.derived, TEXT.coverage, TEXT.operands],
  absent: [TEXT.absent],
  unsupported_architecture: [TEXT.architecture],
  no_file_bytes: [TEXT.noFileBytes],
};

const describeSection = (
  section: MachoSection | undefined,
  status: UnwindStatus,
  sliceOffset: number,
) => ({
  status,
  address: section === undefined ? null : hex(section.address),
  size:
    section === undefined ? null : uint32OrNull(section.declared_range.size),
  file_offset:
    section === undefined || status !== "present"
      ? null
      : uint32OrNull(BigInt(sliceOffset) + section.declared_range.offset),
});

const describeEhFrame = (
  section: MachoSection | undefined,
): MachoUnwindRanges["eh_frame"] => {
  if (section === undefined) return null;
  const size = uint32OrNull(section.declared_range.size);
  return size === null ? null : { address: hex(section.address), size };
};

export const parseMachoUnwindRangesFromHandle = async (
  handle: StableArtifactHandle,
  artifact: MachoUnwindRanges["artifact"],
  input: InspectMachoUnwindRangesInput,
  signal?: AbortSignal,
): Promise<MachoUnwindRanges> => {
  assertArtifactReadActive(signal);
  const selected = await requireSelectedNativeImageFromReader(
    OPERATION,
    artifact.path,
    handle,
    input.architecture,
  );
  const image = await readMachoImageFromReader(
    selected.source,
    input.max_structure_bytes,
  );
  const facts = locateUnwind(image);
  const { status, header, table } = await decodeUnwindInfo(
    selected.source,
    facts,
    input,
    signal,
  );
  const coverage = describeCoverage(facts, status, table);
  const returned = table.functions.length + table.pages.length;
  const end = input.offset + returned;
  return {
    artifact,
    format: "macho",
    architecture: facts.architecture,
    bits: image.bits,
    byte_order: image.byte_order,
    ...(selected.selection === null
      ? {}
      : { selected_slice: selected.selection }),
    image_base: facts.text === undefined ? null : hex(facts.text.address),
    unwind_info: {
      ...describeSection(facts.unwind, status, selected.fileOffset),
      ...header,
    },
    eh_frame: describeEhFrame(facts.ehFrame),
    coverage,
    page: {
      kind: input.kind,
      offset: input.offset,
      limit: input.limit,
      returned,
      total: table.total,
      next_offset: end < table.total ? end : null,
    },
    functions: [...table.functions],
    pages: [...table.pages],
    limitations: [
      ...STATUS_LIMITATIONS[status],
      ...(coverage.duplicate_sections > 0 ? [TEXT.duplicateSections] : []),
      ...(coverage.missing_text_anchor > 0 ? [TEXT.missingText] : []),
      ...(coverage.text_not_at_header > 0 ? [TEXT.textNotAtHeader] : []),
      ...headerLimitations(header),
      ...selected.limitations,
    ],
  };
};
