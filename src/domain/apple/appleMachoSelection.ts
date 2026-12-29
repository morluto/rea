import { hexLiteral } from "../hexLiteral.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../parseFailure.js";
import { LC } from "./machoLoadCommandCodes.js";
import type { FileMapping, ZeroFillMapping } from "../virtualFileMapping.js";
import {
  MACHO_DYLIB_NAME_MIN,
  machoDependencyCommand,
  readMachoDylibCommandFacts,
} from "./machoDylibCommand.js";
import {
  machoSectionHeaderSize,
  readMachoSectionHeader,
} from "./machoSectionHeader.js";
import {
  admitMachoSegmentMapping,
  machoSegmentSectionTableFits,
  readMachoSegmentHeader,
} from "./machoSegmentHeader.js";
import {
  machoFixedWordFieldNames,
  MachoLoadCommandCursor,
  readMachoDyldInfoCommand,
  readMachoLinkeditDataCommand,
  machoCommandTableIssue,
  readMachoLoadCommandDeclarations,
} from "./machoLoadCommands.js";
import {
  BinaryFormatFailure,
  createFileMappingIndex,
  isBinaryStringReadLimit,
} from "../binaryContainer.js";

import type { FixupCommands } from "./appleMachoFixups.js";
import { decodeMachoFixedName, decodeMachoName } from "./appleMachoNames.js";
import type { SelectedNativeImage } from "./machoSliceSelection.js";

export interface Segment {
  address: bigint;
  declaredAddress?: bigint;
  size: bigint;
  offset: number;
  executable: boolean;
}

export interface Section {
  name: string;
  address: bigint;
  size: number;
}

export interface MachoLayout {
  segments: Segment[];
  sections: Section[];
  selectedImage: {
    readonly container: "thin" | "fat";
    readonly offset: number;
    readonly byteLength: number;
    readonly cpuType: number;
    readonly cpuSubtype: number;
    readonly containerTableSha256: string | null;
  };
  fixups: FixupCommands;
  baseAddress: bigint;
  offset(address: bigint, size?: number): number;
  isZeroFill(address: bigint, size: number): boolean;
  readCString(address: bigint, maximumBytes?: number): Buffer;
}

const hex = hexLiteral;

export const parseMachoLayout = (
  bytes: Buffer,
  selected: SelectedNativeImage,
): MachoLayout => {
  const slice = selected.fileOffset;
  const sliceEnd = slice + selected.bytes.length;
  const selectedBytes = bytes.subarray(slice, sliceEnd);
  if (selectedBytes.length < 4)
    throw truncatedInput("macho", "Truncated Mach-O header", {
      field: "magic",
      offset: slice,
      extent: { availableBytes: selectedBytes.length, requiredBytes: 4 },
    });
  const declarations = readMachoLoadCommandDeclarations(
    selectedBytes,
    selectedBytes.length,
  );
  if (!declarations.ok)
    throw truncatedInput("macho", "Truncated Mach-O header", {
      field: "header",
      offset: slice,
      extent: declarations.error.extent,
    });
  if (declarations.value === null) {
    if (selectedBytes.length < 32)
      throw truncatedInput("macho", "Truncated Mach-O header");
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
  if (issue?.kind === "extent")
    throw truncatedInput(
      "macho",
      "Truncated Mach-O load command table in selected image",
      {
        field: "load_commands",
        offset: slice + table.headerSize,
        extent: {
          availableBytes: selectedBytes.length - table.headerSize,
          requiredBytes: table.commandBytes,
        },
      },
    );
  if (issue !== null) throw malformedInput("macho", issue.message);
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
    if (!frame.ok) throw malformedInput("macho", frame.error.message);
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
  const { segments, sections, chained, binds, rebases, dylibs } = state;
  const mappings = createFileMappingIndex(state.mappings, state.zeroFills);
  const offset = (address: bigint, size = 1): number => {
    try {
      return mappings.offset(address, size);
    } catch (cause) {
      if (!(cause instanceof BinaryFormatFailure)) throw cause;
      throw malformedInput(
        "macho",
        `Unmapped or ambiguous metadata pointer ${hex(address)}`,
        { cause },
      );
    }
  };
  const isZeroFill = (address: bigint, size: number): boolean => {
    try {
      return mappings.isZeroFilled(address, size);
    } catch (cause) {
      if (!(cause instanceof BinaryFormatFailure)) throw cause;
      return false;
    }
  };
  const readCString = (address: bigint, maximumBytes?: number): Buffer => {
    offset(address);
    const sliceBytes = sliceEnd - slice;
    const callerBound = maximumBytes !== undefined && maximumBytes < sliceBytes;
    try {
      return mappings.readCString(
        bytes,
        address,
        callerBound ? maximumBytes : sliceBytes,
      );
    } catch (cause) {
      if (callerBound && isBinaryStringReadLimit(cause)) throw cause;
      if (
        !(cause instanceof BinaryFormatFailure) &&
        !isBinaryStringReadLimit(cause)
      )
        throw cause;
      throw malformedInput(
        "macho",
        `Unterminated or unmapped metadata string ${hex(address)}`,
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
    isZeroFill,
    readCString,
    fixups: { chained, binds, rebases, dylibs },
    baseAddress: state.baseAddress ?? 0n,
  };
};

interface LayoutState {
  readonly slice: number;
  readonly sliceEnd: number;
  readonly segments: Segment[];
  readonly mappings: FileMapping[];
  readonly zeroFills: ZeroFillMapping[];
  readonly sections: Section[];
  readonly dylibs: FixupCommands["dylibs"][number][];
  readonly binds: FixupCommands["binds"][number][];
  readonly rebases: FixupCommands["rebases"][number][];
  chained: FixupCommands["chained"];
  dyldInfo: boolean;
  baseAddress: bigint | undefined;
}

interface LoadCommand {
  readonly cursor: number;
  readonly kind: number;
  readonly size: number;
}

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
  if (!parsed.ok)
    throw truncatedInput("macho", "Truncated segment command", {
      offset: cursor,
      field: "segment_command",
      extent: parsed.error.extent,
    });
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
    size: unmapped ? 0n : fileSize,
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
  const sectionWidth = machoSectionHeaderSize(true);
  if (!machoSegmentSectionTableFits(parsed.value, size, true))
    throw truncatedInput("macho", "Truncated section table", {
      offset: cursor + headerSize,
      field: "section_table",
      extent: {
        availableBytes: size - headerSize,
        requiredBytes: count * sectionWidth,
      },
    });
  for (let section = 0; section < count; section++) {
    const position = cursor + headerSize + section * sectionWidth;
    const parsedSection = readMachoSectionHeader(
      bytes.subarray(position, position + sectionWidth),
      true,
      true,
    );
    if (!parsedSection.ok)
      throw truncatedInput("macho", "Truncated section table");
    const { nameBytes, address, size: sectionSize } = parsedSection.value;
    if (sectionSize > BigInt(Number.MAX_SAFE_INTEGER))
      throw malformedInput("macho", "Section size exceeds exact numeric range");
    state.sections.push({
      name: decodeMachoFixedName(nameBytes),
      address,
      size: Number(sectionSize),
    });
  }
};

const collectFixupCommand = (
  bytes: Buffer,
  { cursor, kind, size }: LoadCommand,
  state: LayoutState,
): void => {
  const shortCommand = (detail: string) => {
    const fields = machoFixedWordFieldNames(kind);
    const requiredBytes =
      fields === undefined ? MACHO_DYLIB_NAME_MIN : 8 + fields.length * 4;
    return truncatedInput("macho", detail, {
      offset: cursor,
      field: "load_command",
      extent: { availableBytes: size, requiredBytes },
    });
  };
  const range = (relativeOffset: number, length: number) => {
    const offset = state.slice + relativeOffset;
    if (offset + length > state.sliceEnd)
      throw malformedInput("macho", "Fixup data exceeds the Mach-O slice");
    return { offset, size: length };
  };
  if (kind === LC.DYLD_CHAINED_FIXUPS) {
    const data = readMachoLinkeditDataCommand(
      kind,
      bytes.subarray(cursor, cursor + size),
      true,
    );
    if (data === null) throw shortCommand("Truncated chained-fixups command");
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
    if (fields === null) throw shortCommand("Truncated dyld-info command");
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
        throw shortCommand("Truncated dylib command");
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
