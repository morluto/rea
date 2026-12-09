import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../parseFailure.js";
import { LC } from "./machoLoadCommandCodes.js";
import type { FileMapping, ZeroFillMapping } from "../virtualFileMapping.js";
import {
  machoDependencyCommand,
  readMachoDylibCommandFacts,
} from "./machoDylibCommand.js";
import {
  isMachoZeroFillSection,
  machoSectionHeaderSize,
  readMachoSectionHeader,
} from "./machoSectionHeader.js";
import {
  admitMachoSegmentMapping,
  machoSegmentSectionTableFits,
  readMachoSegmentHeader,
} from "./machoSegmentHeader.js";
import {
  MachoLoadCommandCursor,
  readMachoDyldInfoCommand,
  readMachoLinkeditDataCommand,
  machoCommandTableIssue,
  readMachoLoadCommandDeclarations,
} from "./machoLoadCommands.js";
import {
  BinaryFormatFailure,
  createFileMappingIndex,
} from "../binaryContainer.js";

import type { FixupCommands } from "./appleMachoFixups.js";
import { decodeMachoFixedName, decodeMachoName } from "./appleMachoNames.js";
import type { SelectedNativeImage } from "./machoSliceSelection.js";

/** One mapped Mach-O segment with file-backed VA range. */
export interface Segment {
  address: bigint;
  /** Declared VM base when a leading zero-fill separates it from file backing. */
  declaredAddress?: bigint;
  size: bigint;
  offset: number;
  executable: boolean;
}

/** Named Mach-O section within a loaded segment. */
export interface Section {
  name: string;
  address: bigint;
  size: number;
  /**
   * Bytes from `address` that the file backs with one translation, at most
   * `size`. A header may declare a section larger than its file bytes; record
   * scans read only this prefix, so their work follows the admitted input.
   */
  fileBackedSize: number;
  /**
   * Why the section's own file offset and its segment's mapping disagree
   * about its bytes; such a section has no established backing.
   */
  fileBackingConflict: string | null;
}

/**
 * Records of `stride` bytes a section declares, how many its file bytes back,
 * and why the rest cannot be read when they differ.
 */
export const sectionRecordSpan = (
  section: Section,
  stride: number,
): {
  readonly declared: number;
  readonly backed: number;
  readonly unbacked: string | null;
} => {
  const declared = Math.floor(section.size / stride);
  if (section.fileBackingConflict !== null)
    return { declared, backed: 0, unbacked: section.fileBackingConflict };
  const backed = Math.floor(section.fileBackedSize / stride);
  return {
    declared,
    backed,
    unbacked:
      backed === declared
        ? null
        : `${section.name} at ${hex(section.address)} declares ${String(declared)} records, but file bytes back only ${String(backed)}`,
  };
};

/**
 * Why the first `bytes` of a section are not established file bytes, or null
 * when they are. Readers of a fixed-size section header use this, as record
 * scans use {@link sectionRecordSpan}, so neither reads past the backing.
 */
export const sectionBackingGap = (
  section: Section,
  bytes: number,
): string | null =>
  section.fileBackingConflict ??
  (section.fileBackedSize >= bytes
    ? null
    : `${section.name} at ${hex(section.address)} needs ${String(bytes)} bytes, but file bytes back only ${String(section.fileBackedSize)}`);

/** Parsed little-endian 64-bit Mach-O layout for the selected architecture slice. */
export interface MachoLayout {
  segments: Segment[];
  sections: Section[];
  /** CPU identity and exact byte range selected from this source artifact. */
  selectedImage: {
    readonly container: "thin" | "fat";
    readonly offset: number;
    readonly byteLength: number;
    readonly cpuType: number;
    readonly cpuSubtype: number;
    readonly containerTableSha256: string | null;
  };
  /** Fixup load commands and dependent dylibs of the selected slice. */
  fixups: FixupCommands;
  /** VM address of the segment that maps file offset 0 (the preferred load address). */
  baseAddress: bigint;
  /** Map a virtual address range onto a file offset within the selected slice. */
  offset(address: bigint, size?: number): number;
}

const hex = (value: bigint) => `0x${value.toString(16)}`;

/**
 * Parse segments/sections of the little-endian 64-bit image `selectMachoSlice`
 * selected from `bytes`; the selection owns slice choice and CPU admission.
 */
export const parseMachoLayout = (
  bytes: Buffer,
  selected: SelectedNativeImage,
): MachoLayout => {
  if (bytes.length < 4)
    throw truncatedInput("macho", "Truncated Mach-O header");
  const slice = selected.fileOffset;
  const sliceEnd = slice + selected.bytes.length;
  if (slice + 4 > sliceEnd)
    throw truncatedInput("macho", "Truncated Mach-O header");
  const selectedBytes = bytes.subarray(slice, sliceEnd);
  const declarations = readMachoLoadCommandDeclarations(
    selectedBytes,
    selectedBytes.length,
  );
  if (!declarations.ok)
    throw truncatedInput("macho", "Truncated Mach-O header");
  if (declarations.value === null) {
    if (selectedBytes.length < 32)
      throw truncatedInput("macho", "Truncated Mach-O header");
    // No Mach-O magic this reader knows: an unsupported header, and not a
    // recognized class with a metadata capability limit.
    throw unsupportedInput(
      "macho",
      "Only little-endian 64-bit Mach-O metadata is supported",
    );
  }
  const table = declarations.value;
  const { cpuType, cpuSubtype } = table.identity;
  const fat = selected.selection;
  if (table.wide && !table.littleEndian) {
    if (cpuType !== 0x01000012)
      throw new BinaryFormatFailure(
        "unsupported",
        "Unsupported big-endian Mach-O CPU type",
      );
    throw new BinaryFormatFailure(
      "unsupported",
      "Unsupported big-endian 64-bit PowerPC Mach-O metadata",
      {
        format: "macho",
        undecodedContent: true,
      },
    );
  }
  if (!table.wide)
    throw new BinaryFormatFailure(
      "unsupported",
      "Unsupported 32-bit Mach-O metadata",
      {
        format: "macho",
        undecodedContent: true,
      },
    );
  const issue = machoCommandTableIssue(table, selectedBytes.length);
  if (issue !== null)
    throw malformedInput(
      "macho",
      issue.kind === "extent"
        ? "Malformed Mach-O command bounds"
        : issue.message,
    );
  const state: LayoutState = {
    slice,
    sliceEnd,
    segments: [],
    mappings: [],
    zeroFills: [],
    sections: [],
    dylibs: [],
    binds: [],
    rebases: [],
    chained: null,
    dyldInfo: false,
    baseAddress: undefined,
  };
  const framing = new MachoLoadCommandCursor(table);
  while (framing.nextOffset !== null) {
    const cursor = slice + table.headerSize + framing.nextOffset;
    const frame = framing.read(bytes.subarray(cursor, cursor + 8));
    if (!frame.ok) throw malformedInput("macho", frame.error);
    const command = {
      cursor,
      kind: frame.value.command,
      size: frame.value.size,
    };
    if (command.kind === LC.SEGMENT)
      throw malformedInput(
        "macho",
        "Mach-O segment command does not match the header width",
      );
    if (command.kind === LC.SEGMENT_64) collectSegment(bytes, command, state);
    else collectFixupCommand(bytes, command, state);
  }
  const complete = framing.finish();
  if (!complete.ok) throw malformedInput("macho", complete.error);
  const { segments, chained, binds, rebases, dylibs } = state;
  const mappings = createFileMappingIndex(state.mappings, state.zeroFills);
  const translates = (address: bigint, size: number): boolean => {
    try {
      mappings.offset(address, size);
      return true;
    } catch (cause) {
      if (cause instanceof BinaryFormatFailure) return false;
      throw cause;
    }
  };
  /** Longest prefix of the section that one file translation backs. */
  const fileBackedSize = ({ address, size }: DeclaredSection): number => {
    if (size === 0 || translates(address, size)) return size;
    let backed = 0;
    let unbacked = size;
    while (unbacked - backed > 1) {
      const middle = backed + Math.floor((unbacked - backed) / 2);
      if (translates(address, middle)) backed = middle;
      else unbacked = middle;
    }
    return backed;
  };
  /**
   * A section's bytes are those its declaring segment maps for its address,
   * and the image-wide map and the section's own header offset must name the
   * same bytes. A zero-fill section, and one whose header offset is 0 (the
   * Mach-O header itself, which stripped dSYM headers use), declares no file
   * bytes, so it has no file backing whatever its segment maps.
   */
  const fileBackingConflict = (
    section: DeclaredSection,
    backedSize: number,
  ): string | null => {
    if (backedSize === 0) return null;
    const name = `${section.name} at ${hex(section.address)}`;
    const { segment } = section;
    const relative = section.address - segment.address;
    if (!segment.mapped || relative < 0n || relative >= segment.fileSize)
      return `${name} lies outside the file bytes of the segment that declares it`;
    const declared = Number(segment.fileOffset + relative);
    const mapped = mappings.offset(section.address, 1) - state.slice;
    if (mapped !== declared)
      return `${name} is at file offset ${String(declared)} in the segment that declares it, but the image maps that address to file offset ${String(mapped)}`;
    return section.fileOffset === declared
      ? null
      : `${name} declares file offset ${String(section.fileOffset)}, but its segment maps that address to file offset ${String(declared)}`;
  };
  const sections = state.sections.map((declared): Section => {
    const declaresFileBytes = !declared.zeroFill && declared.fileOffset !== 0;
    const imageBacked = declaresFileBytes ? fileBackedSize(declared) : 0;
    const conflict = fileBackingConflict(declared, imageBacked);
    // Bytes past the declaring segment's file range belong to another segment.
    const segmentBacked = Math.max(
      0,
      Number(
        declared.segment.fileSize -
          (declared.address - declared.segment.address),
      ),
    );
    return {
      name: declared.name,
      address: declared.address,
      size: declared.size,
      fileBackedSize:
        conflict === null ? Math.min(imageBacked, segmentBacked) : 0,
      fileBackingConflict: conflict,
    };
  });
  const offset = (address: bigint, size = 1): number => {
    try {
      return mappings.offset(address, size);
    } catch (cause) {
      // Metadata consumers retain partial facts when a pointer is unavailable.
      // Mapping interpretation belongs to the shared image reader, including
      // aliases that only overlap part of the span.
      if (!(cause instanceof BinaryFormatFailure)) throw cause;
      throw malformedInput(
        "macho",
        `Unmapped or ambiguous metadata pointer ${hex(address)}`,
        { cause },
      );
    }
  };
  return {
    segments,
    sections,
    selectedImage: {
      container: fat === null ? "thin" : "fat",
      offset: slice,
      byteLength: sliceEnd - slice,
      cpuType,
      cpuSubtype,
      containerTableSha256: fat?.container_table_sha256 ?? null,
    },
    offset,
    fixups: { chained, binds, rebases, dylibs },
    baseAddress: state.baseAddress ?? 0n,
  };
};

/** A section as its header declares it, before file backing is known. */
type DeclaredSection = Omit<
  Section,
  "fileBackedSize" | "fileBackingConflict"
> & {
  /** Slice-relative file offset from the section header. */
  readonly fileOffset: number;
  readonly zeroFill: boolean;
  /** File mapping of the segment command that declares the section. */
  readonly segment: {
    readonly address: bigint;
    readonly fileSize: bigint;
    /** Slice-relative. */
    readonly fileOffset: bigint;
    /** Whether the segment maps file bytes into the image. */
    readonly mapped: boolean;
  };
};

/** Load commands and fixup ranges collected while walking one slice. */
interface LayoutState {
  readonly slice: number;
  readonly sliceEnd: number;
  readonly segments: Segment[];
  readonly mappings: FileMapping[];
  readonly zeroFills: ZeroFillMapping[];
  readonly sections: DeclaredSection[];
  readonly dylibs: FixupCommands["dylibs"][number][];
  readonly binds: FixupCommands["binds"][number][];
  readonly rebases: FixupCommands["rebases"][number][];
  chained: FixupCommands["chained"];
  /** Whether an LC_DYLD_INFO or LC_DYLD_INFO_ONLY command was read. */
  dyldInfo: boolean;
  baseAddress: bigint | undefined;
}

/** One load command header inside the selected slice. */
interface LoadCommand {
  readonly cursor: number;
  readonly kind: number;
  readonly size: number;
}

/** Record an `LC_SEGMENT_64` and its section table. */
const collectSegment = (
  bytes: Buffer,
  { cursor, size }: LoadCommand,
  state: LayoutState,
): void => {
  const parsed = readMachoSegmentHeader(
    bytes.subarray(cursor, cursor + size),
    true,
    true,
  );
  if (!parsed.ok) throw truncatedInput("macho", "Truncated segment command");
  const {
    address,
    nameBytes,
    fileSize,
    fileOffset,
    protection,
    sectionCount: count,
    headerSize,
  } = parsed.value;
  const admitted = admitMachoSegmentMapping(parsed.value, 64);
  if (!admitted.ok) throw malformedInput("macho", admitted.error.message);
  const { unmapped, fileAddress, zeroFill } = admitted.value;
  if (fileOffset + fileSize > BigInt(state.sliceEnd - state.slice))
    throw malformedInput("macho", "Segment file range exceeds target bytes");
  const name = decodeMachoFixedName(nameBytes);
  state.segments.push({
    address: fileAddress,
    ...(fileAddress === address ? {} : { declaredAddress: address }),
    size: fileSize,
    offset: state.slice + Number(fileOffset),
    executable: (protection & 4) !== 0,
  });
  if (!unmapped && name !== "__PAGEZERO")
    state.mappings.push({
      address: fileAddress,
      size: Number(fileSize),
      offset: state.slice + Number(fileOffset),
    });
  if (zeroFill !== null && name !== "__PAGEZERO")
    state.zeroFills.push(zeroFill);
  if (!unmapped && name !== "__PAGEZERO" && fileOffset === 0n && fileSize > 0n)
    state.baseAddress ??= fileAddress;
  if (!machoSegmentSectionTableFits(parsed.value, size, true))
    throw truncatedInput("macho", "Truncated section table");
  const sectionWidth = machoSectionHeaderSize(true);
  for (let section = 0; section < count; section++) {
    const position = cursor + headerSize + section * sectionWidth;
    const parsedSection = readMachoSectionHeader(
      bytes.subarray(position, position + sectionWidth),
      true,
      true,
    );
    if (!parsedSection.ok)
      throw truncatedInput("macho", "Truncated section table");
    const {
      nameBytes,
      address,
      size: sectionSize,
      offset: sectionOffset,
      flags,
    } = parsedSection.value;
    if (sectionSize > BigInt(Number.MAX_SAFE_INTEGER))
      throw malformedInput("macho", "Section size exceeds exact numeric range");
    state.sections.push({
      name: decodeMachoFixedName(nameBytes),
      address,
      size: Number(sectionSize),
      fileOffset: sectionOffset,
      zeroFill: isMachoZeroFillSection(flags),
      segment: {
        address: fileAddress,
        fileSize,
        fileOffset,
        mapped: !unmapped && name !== "__PAGEZERO",
      },
    });
  }
};

/** Record fixup data ranges and dylib install names from one load command. */
const collectFixupCommand = (
  bytes: Buffer,
  { cursor, kind, size }: LoadCommand,
  state: LayoutState,
): void => {
  const range = (relativeOffset: number, length: number) => {
    const offset = state.slice + relativeOffset;
    if (offset + length > state.sliceEnd)
      throw malformedInput("macho", "Fixup data exceeds the Mach-O slice");
    return { offset, size: length };
  };
  // An image has one fixup table of each kind; with a repeat, neither table
  // is the image's, so the slice is refused rather than read by position.
  if (kind === LC.DYLD_CHAINED_FIXUPS) {
    const data = readMachoLinkeditDataCommand(
      kind,
      bytes.subarray(cursor, cursor + size),
      true,
    );
    if (data === null)
      throw truncatedInput("macho", "Truncated chained-fixups command");
    if (state.chained !== null)
      throw malformedInput(
        "macho",
        "Mach-O slice declares more than one LC_DYLD_CHAINED_FIXUPS command",
      );
    state.chained = range(data.dataOffset, data.dataSize);
  } else if (kind === LC.DYLD_INFO || kind === LC.DYLD_INFO_ONLY) {
    const fields = readMachoDyldInfoCommand(
      bytes.subarray(cursor, cursor + size),
      true,
    );
    if (fields === null)
      throw truncatedInput("macho", "Truncated dyld-info command");
    if (state.dyldInfo)
      throw malformedInput(
        "macho",
        "Mach-O slice declares more than one LC_DYLD_INFO or LC_DYLD_INFO_ONLY command",
      );
    state.dyldInfo = true;
    const rebase = range(fields.rebase_off, fields.rebase_size);
    if (rebase.size > 0) state.rebases.push(rebase);
    for (const [stream, offset, length] of [
      ["bind", fields.bind_off, fields.bind_size],
      ["weak", fields.weak_bind_off, fields.weak_bind_size],
      ["lazy", fields.lazy_bind_off, fields.lazy_bind_size],
    ] as const) {
      const bound = range(offset, length);
      if (bound.size > 0) state.binds.push({ ...bound, stream });
    }
  } else if (machoDependencyCommand(kind) !== null) {
    const parsed = readMachoDylibCommandFacts(
      bytes.subarray(cursor, cursor + size),
      kind,
      true,
    );
    if (!parsed.ok) {
      if (parsed.error._tag === "InvalidMachoDylibCommand")
        throw truncatedInput("macho", "Truncated dylib command");
      if (parsed.error.reason === "unterminated")
        throw truncatedInput("macho", "Unterminated dylib install name");
      throw malformedInput(
        "macho",
        "Dylib install name is outside its load command",
      );
    }
    const { nameBytes } = parsed.value;
    state.dylibs.push(
      decodeMachoName(
        Buffer.from(
          nameBytes.buffer,
          nameBytes.byteOffset,
          nameBytes.byteLength,
        ),
      ),
    );
  }
};
