import {
  MACHO_DYLIB_FIELDS_OFFSET,
  MACHO_DYLIB_NAME_MIN,
  machoDylibFieldsSize,
  readMachoDylibFields,
} from "./machoDylibCommand.js";
import { LC, LC_REQ_DYLD } from "./machoLoadCommandCodes.js";
import {
  MachoLoadCommandCursor,
  machoWordReader,
  decodeMachoFixedWordFields,
  machoFixedWordFieldNames,
  readMachoLoadCommandTableHeader,
  type MachoHeaderDeclarations,
} from "./machoLoadCommands.js";
import {
  classifyMachoVersionMinCommand,
  type MachoVersionMinPlatform,
} from "./machoPlatform.js";
import {
  machoSegmentHeaderSize,
  machoSegmentSectionTableFits,
  readMachoSegmentHeader,
} from "./machoSegmentHeader.js";
import {
  machoSectionHeaderSize,
  readMachoSectionHeader,
  type MachoSectionHeader,
} from "./machoSectionHeader.js";
import { createHash } from "node:crypto";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
} from "../parseFailure.js";
import { invariantViolation } from "../internalInvariant.js";
import { isSafeByteRange } from "../../kernel/isSafeByteRange.js";

const withoutRequiredByDyld = (code: number): number => code & ~LC_REQ_DYLD;
const DYLIB_COMMANDS = new Set([
  LC.LOAD_DYLIB,
  LC.ID_DYLIB,
  withoutRequiredByDyld(LC.LOAD_WEAK_DYLIB),
  LC.LOAD_WEAK_DYLIB,
  withoutRequiredByDyld(LC.REEXPORT_DYLIB),
  LC.REEXPORT_DYLIB,
  LC.LAZY_LOAD_DYLIB,
  withoutRequiredByDyld(LC.LOAD_UPWARD_DYLIB),
  LC.LOAD_UPWARD_DYLIB,
]);
const MINIMUM_STRING_OFFSETS = new Map<number, number>([
  [LC.LOADFVMLIB, 20],
  [LC.IDFVMLIB, 20],
  [LC.PREBOUND_DYLIB, 20],
  [LC.FVMFILE, 16],
  [LC.LOAD_DYLINKER, 12],
  [LC.ID_DYLINKER, 12],
  [LC.SUB_FRAMEWORK, 12],
  [LC.SUB_UMBRELLA, 12],
  [LC.SUB_CLIENT, 12],
  [LC.SUB_LIBRARY, 12],
  [LC.RPATH, 12],
  [LC.DYLD_ENVIRONMENT, 12],
  [LC.TARGET_TRIPLE, 12],
]);

const malformedCommand = (offset: number, field: string, detail: string) =>
  malformedInput("macho", detail, { offset, field });

export type MachoRangeReader = (
  offset: number,
  size: number,
) => Promise<Uint8Array>;

const loadCommandLimit = (
  maximum: number,
  unit: "bytes" | "records" | "projected_bytes",
) =>
  decodeLimit(
    "macho",
    `Mach-O load-command ${unit === "projected_bytes" ? "projected bytes" : unit} exceed the retained output budget`,
    { name: `macho_load_command_${unit}`, maximum },
  );

const PROJECTED_ENVELOPE_BYTES = 8192;
const PROJECTED_COMMAND_BYTES = 2048;
const PROJECTED_SECTION_BYTES = 2048;
const PROJECTED_CHILD_BYTES = 256;
const PROJECTED_STRING_EXPANSION = 24;
const DEFAULT_PROJECTED_BYTES = 64 * 1024 * 1024;
const COMMAND_STRING_PREFIX_BYTES = 4096;

const projectSection = (
  section: MachoSectionHeader,
  retainBytes: (bytes: Uint8Array) => Uint8Array,
) => ({
  name: retainBytes(section.nameBytes),
  segmentName: retainBytes(section.segmentNameBytes),
  address: section.address,
  size: section.size,
  fileOffset: section.offset,
  alignmentExponent: section.alignmentExponent,
  relocationOffset: section.relocationOffset,
  relocationCount: section.relocationCount,
  reserved1: section.reserved1,
  reserved2: section.reserved2,
  ...(section.reserved3 === undefined ? {} : { reserved3: section.reserved3 }),
  flags: section.flags,
});

type NamedSection = Readonly<ReturnType<typeof projectSection>>;

export interface MachoCommandNames {
  readonly sliceSize: number;
  readonly header: {
    readonly wide: boolean;
    readonly littleEndian: boolean;
    readonly cpuType: number;
    readonly cpuSubtype: number;
    readonly fileType: number;
    readonly flags: number;
  };
  readonly commands: readonly {
    readonly index: number;
    readonly command: number;
    readonly offset: number;
    readonly size: number;
    readonly fullyDecoded?: boolean;
    readonly rawSha256: string | null;
    readonly fixedFields?: Readonly<Record<string, number>>;
    readonly segmentName?: Uint8Array;
    readonly segment?: {
      readonly address: bigint;
      readonly memorySize: bigint;
      readonly fileOffset: bigint;
      readonly fileSize: bigint;
      readonly maxProtection: number;
      readonly protection: number;
      readonly flags: number;
    };
    readonly sections?: readonly NamedSection[];
    readonly commandString?: Uint8Array;
    readonly commandStringOffset?: number;
    readonly dylib?: ReturnType<typeof readMachoDylibFields>;
    readonly legacyBuild?: {
      readonly platform: MachoVersionMinPlatform;
      readonly version: number;
      readonly sdk: number;
    };
    readonly linkerOptions?: readonly Uint8Array[];
    readonly note?: {
      readonly owner: Uint8Array;
      readonly offset: bigint;
      readonly size: bigint;
    };
    readonly fileset?: {
      readonly address: bigint;
      readonly fileOffset: bigint;
      readonly entryId: Uint8Array;
      readonly reserved: number;
    };
    readonly prebound?: {
      readonly moduleCount: number;
      readonly linkedModulesOffset: number;
      readonly linkedModules: Uint8Array;
    };
    readonly fvmlib?: {
      readonly minorVersion: number;
      readonly headerAddress: number;
    };
    readonly fvmfile?: { readonly headerAddress: number };
    readonly uuid?: Uint8Array;
    readonly entrypoint?: {
      readonly offset: bigint;
      readonly stackSize: bigint;
    };
    readonly build?: {
      readonly platform: number;
      readonly minimumOs: number;
      readonly sdk: number;
      readonly tools: readonly {
        readonly tool: number;
        readonly version: number;
      }[];
    };
  }[];
}

export const readMachoCommandNames = async (
  read: MachoRangeReader,
  imageSize: number,
  maximumStringBytes: number,
  maximumRecords: number,
  maximumProjectedBytes = DEFAULT_PROJECTED_BYTES,
  admittedHeader?: MachoHeaderDeclarations,
): Promise<MachoCommandNames> => {
  if (
    !Number.isSafeInteger(maximumStringBytes) ||
    maximumStringBytes < 0 ||
    !Number.isSafeInteger(maximumRecords) ||
    maximumRecords < 0 ||
    !Number.isSafeInteger(maximumProjectedBytes) ||
    maximumProjectedBytes < 0
  )
    throw invariantViolation(
      "Mach-O read limits must be nonnegative safe integers",
    );
  const exact = async (
    offset: number,
    size: number,
    field = "load command range",
  ): Promise<Uint8Array> => {
    if (!isSafeByteRange(offset, size) || offset > imageSize - size)
      throw malformedInput("macho", "Mach-O range exceeds selected slice", {
        offset,
        field,
      });
    const value = await read(offset, size);
    if (value.byteLength > size)
      throw invariantViolation(
        "Mach-O range reader returned more bytes than requested",
      );
    if (value.byteLength < size)
      throw truncatedInput("macho", "Mach-O range is truncated", {
        offset,
        field,
        extent: { availableBytes: value.byteLength, requiredBytes: size },
      });
    return value;
  };
  let table: MachoHeaderDeclarations;
  if (admittedHeader !== undefined) {
    table = admittedHeader;
  } else {
    const header = await exact(0, Math.min(32, imageSize), "Mach-O header");
    const parsed = readMachoLoadCommandTableHeader(header, imageSize);
    if (!parsed.ok) throw malformedInput("macho", parsed.error);
    if (parsed.value === null)
      throw malformedInput("macho", "Selected slice is not Mach-O");
    table = parsed.value;
  }
  const cursor = new MachoLoadCommandCursor(table);
  if (table.commandCount > maximumRecords)
    throw loadCommandLimit(maximumRecords, "records");
  let projectedBytes = 0;
  const chargeProjection = (count: number, perItem: number): void => {
    if (count > Math.floor((maximumProjectedBytes - projectedBytes) / perItem))
      throw loadCommandLimit(maximumProjectedBytes, "projected_bytes");
    projectedBytes += count * perItem;
  };
  chargeProjection(1, PROJECTED_ENVELOPE_BYTES);
  chargeProjection(table.commandCount, PROJECTED_COMMAND_BYTES);
  let records = table.commandCount;
  let retainedStringBytes = 0;
  const stringAllowance = (): number =>
    Math.min(
      maximumStringBytes - retainedStringBytes,
      Math.floor(
        (maximumProjectedBytes - projectedBytes) / PROJECTED_STRING_EXPANSION,
      ),
    );
  const admitStringBytes = (count: number): void => {
    if (count > maximumStringBytes - retainedStringBytes)
      throw loadCommandLimit(maximumStringBytes, "bytes");
    if (count > stringAllowance())
      throw loadCommandLimit(maximumProjectedBytes, "projected_bytes");
  };
  const retain = (bytes: Uint8Array): Uint8Array => {
    admitStringBytes(bytes.byteLength);
    chargeProjection(bytes.byteLength, PROJECTED_STRING_EXPANSION);
    retainedStringBytes += bytes.byteLength;
    return Uint8Array.from(bytes);
  };
  const readString = async (
    offset: number,
    extent: number,
    label: string,
  ): Promise<Uint8Array> => {
    const length = Math.min(extent, stringAllowance() + 1);
    let bytes = await exact(
      offset,
      Math.min(length, COMMAND_STRING_PREFIX_BYTES),
    );
    let end = bytes.indexOf(0);
    if (end < 0 && bytes.byteLength < length) {
      bytes = await exact(offset, length);
      end = bytes.indexOf(0);
    }
    if (end < 0) {
      if (length < extent) admitStringBytes(length);
      throw malformedCommand(offset, label, `${label} is unterminated`);
    }
    return retain(bytes.subarray(0, end));
  };
  const commands: MachoCommandNames["commands"][number][] = [];
  let dylinkerCommands = 0;
  while (cursor.nextOffset !== null) {
    const at = table.headerSize + cursor.nextOffset;
    const row = cursor.read(await exact(at, 8));
    if (!row.ok)
      throw malformedCommand(at, "load command header", row.error.message);
    const frame = row.value;
    if (
      frame.command === LC.LOAD_DYLINKER ||
      frame.command === LC.ID_DYLINKER
    ) {
      dylinkerCommands += 1;
      if (dylinkerCommands > 1)
        throw malformedCommand(
          at,
          "dylinker command",
          "Mach-O slice declares more than one dynamic linker command",
        );
    }
    const fixedNames = machoFixedWordFieldNames(frame.command);
    let fixedFields: Readonly<Record<string, number>> | undefined;
    if (fixedNames !== undefined) {
      const byteLength = fixedNames.length * 4;
      const decoded =
        frame.size < 8 + byteLength
          ? null
          : decodeMachoFixedWordFields(
              frame.command,
              await exact(at + 8, byteLength),
              table.littleEndian,
            );
      if (decoded === null)
        throw malformedCommand(
          at,
          "fixed command fields",
          "Mach-O fixed command fields are truncated",
        );
      fixedFields = decoded;
    }
    const segmentWide =
      frame.command === LC.SEGMENT_64
        ? true
        : frame.command === LC.SEGMENT
          ? false
          : null;
    let segmentName: Uint8Array | undefined;
    let segmentFacts: MachoCommandNames["commands"][number]["segment"];
    let sections: NamedSection[] | undefined;
    if (segmentWide !== null) {
      const segmentHeaderSize = machoSegmentHeaderSize(segmentWide);
      if (frame.size < segmentHeaderSize)
        throw malformedCommand(
          at,
          "segment command",
          "Mach-O segment is truncated",
        );
      const segmentBytes = await exact(at, segmentHeaderSize);
      const segment = readMachoSegmentHeader(
        segmentBytes,
        segmentWide,
        table.littleEndian,
      );
      if (!segment.ok)
        throw malformedCommand(at, "segment command", segment.error.message);
      const width = machoSectionHeaderSize(segmentWide);
      if (!machoSegmentSectionTableFits(segment.value, frame.size, segmentWide))
        throw malformedCommand(
          at,
          "section table",
          "Mach-O section table is truncated",
        );
      if (segment.value.sectionCount > maximumRecords - records)
        throw loadCommandLimit(maximumRecords, "records");
      chargeProjection(segment.value.sectionCount, PROJECTED_SECTION_BYTES);
      records += segment.value.sectionCount;
      segmentName = retain(segment.value.nameBytes);
      segmentFacts = {
        address: segment.value.address,
        memorySize: segment.value.memorySize,
        fileOffset: segment.value.fileOffset,
        fileSize: segment.value.fileSize,
        maxProtection: segment.value.maxProtection,
        protection: segment.value.protection,
        flags: segment.value.flags,
      };
      sections = [];
      for (let i = 0; i < segment.value.sectionCount; i++) {
        const sectionBytes = await exact(
          at + segmentHeaderSize + i * width,
          width,
        );
        const section = readMachoSectionHeader(
          sectionBytes,
          segmentWide,
          table.littleEndian,
        );
        if (!section.ok)
          throw malformedCommand(at, "section table", section.error.message);
        sections.push(projectSection(section.value, retain));
      }
    }
    let commandString: Uint8Array | undefined;
    let commandStringOffset: number | undefined;
    let dylib: MachoCommandNames["commands"][number]["dylib"];
    const isDylib = DYLIB_COMMANDS.has(frame.command);
    const minimum = isDylib
      ? MACHO_DYLIB_NAME_MIN
      : MINIMUM_STRING_OFFSETS.get(frame.command);
    if (minimum !== undefined) {
      if (frame.size < 12)
        throw malformedCommand(
          at,
          "command string offset",
          "Mach-O command string offset is truncated",
        );
      const data = await exact(at + 8, 4);
      const offset = machoWordReader(data, table.littleEndian).u32(0);
      if (offset < minimum || offset >= frame.size)
        throw malformedCommand(
          at,
          "command string offset",
          "Mach-O command string offset is invalid",
        );
      commandString = await readString(
        at + offset,
        frame.size - offset,
        "Mach-O command string",
      );
      commandStringOffset = offset;
      if (isDylib)
        dylib = readMachoDylibFields(
          await exact(
            at + MACHO_DYLIB_FIELDS_OFFSET,
            machoDylibFieldsSize(frame.command, offset),
          ),
          frame.command,
          offset,
          table.littleEndian,
        );
    }
    let prebound: MachoCommandNames["commands"][number]["prebound"];
    if (frame.command === LC.PREBOUND_DYLIB) {
      const data = await exact(at + 12, 8);
      const view = machoWordReader(data, table.littleEndian);
      const moduleCount = view.u32(0);
      const linkedModulesOffset = view.u32(4);
      const length = Math.ceil(moduleCount / 8);
      if (linkedModulesOffset < 20 || linkedModulesOffset > frame.size - length)
        throw malformedCommand(
          at,
          "prebound module bitmap",
          "Mach-O prebound module bitmap exceeds its command",
        );
      admitStringBytes(length);
      prebound = {
        moduleCount,
        linkedModulesOffset,
        linkedModules: retain(await exact(at + linkedModulesOffset, length)),
      };
    }
    let fvmlib: MachoCommandNames["commands"][number]["fvmlib"];
    if (frame.command === LC.LOADFVMLIB || frame.command === LC.IDFVMLIB) {
      const data = await exact(at + 12, 8);
      const view = machoWordReader(data, table.littleEndian);
      fvmlib = {
        minorVersion: view.u32(0),
        headerAddress: view.u32(4),
      };
    }
    let fvmfile: MachoCommandNames["commands"][number]["fvmfile"];
    if (frame.command === LC.FVMFILE) {
      const data = await exact(at + 12, 4);
      fvmfile = {
        headerAddress: machoWordReader(data, table.littleEndian).u32(0),
      };
    }
    let linkerOptions: Uint8Array[] | undefined;
    if (frame.command === LC.LINKER_OPTION) {
      if (frame.size < 12)
        throw malformedCommand(
          at,
          "linker option count",
          "Mach-O linker option count is truncated",
        );
      const countBytes = await exact(at + 8, 4);
      const count = machoWordReader(countBytes, table.littleEndian).u32(0);
      if (count > frame.size - 12)
        throw malformedCommand(
          at,
          "linker option table",
          "Mach-O linker option table is truncated",
        );
      if (count > maximumRecords - records)
        throw loadCommandLimit(maximumRecords, "records");
      chargeProjection(count, PROJECTED_CHILD_BYTES);
      records += count;
      linkerOptions = [];
      let offset = 12;
      let current = new Uint8Array(0);
      let currentLength = 0;
      while (linkerOptions.length < count && offset < frame.size) {
        const length = Math.min(frame.size - offset, 4096);
        const bytes = await exact(at + offset, length);
        offset += length;
        for (const byte of bytes) {
          if (byte === 0) {
            linkerOptions.push(retain(current.subarray(0, currentLength)));
            current = new Uint8Array(0);
            currentLength = 0;
            if (linkerOptions.length === count) break;
          } else {
            const remaining = stringAllowance();
            if (currentLength >= remaining) admitStringBytes(currentLength + 1);
            if (currentLength === current.byteLength) {
              const capacity = Math.min(
                remaining,
                Math.max(32, current.byteLength * 2),
              );
              const expanded = new Uint8Array(capacity);
              expanded.set(current);
              current = expanded;
            }
            current[currentLength++] = byte;
          }
        }
      }
      if (linkerOptions.length !== count)
        throw malformedCommand(
          at,
          "linker option",
          "Mach-O linker option is unterminated",
        );
    }
    let legacyBuild: MachoCommandNames["commands"][number]["legacyBuild"];
    const versionMin = classifyMachoVersionMinCommand(
      frame.command,
      frame.size,
    );
    if (versionMin?.kind === "truncated")
      throw malformedCommand(
        at,
        "minimum version command",
        "Mach-O minimum version command is truncated",
      );
    if (versionMin?.kind === "exact") {
      const bytes = await exact(at + 8, 8);
      const view = machoWordReader(bytes, table.littleEndian);
      legacyBuild = {
        platform: versionMin.platform,
        version: view.u32(0),
        sdk: view.u32(4),
      };
    }
    let note: MachoCommandNames["commands"][number]["note"];
    if (frame.command === LC.NOTE) {
      if (frame.size < 40)
        throw malformedCommand(
          at,
          "note command",
          "Mach-O note command is truncated",
        );
      const data = await exact(at + 8, 32);
      const view = machoWordReader(data, table.littleEndian);
      note = {
        owner: retain(data.subarray(0, 16)),
        offset: view.word(16, 64),
        size: view.word(24, 64),
      };
    }
    let fileset: MachoCommandNames["commands"][number]["fileset"];
    let filesetStringStartsAfterHeader = false;
    let filesetStringEnd: number | undefined;
    if (frame.command === LC.FILESET_ENTRY) {
      if (frame.size < 32)
        throw malformedCommand(
          at,
          "fileset command",
          "Mach-O fileset command is truncated",
        );
      const data = await exact(at + 8, 24);
      const view = machoWordReader(data, table.littleEndian);
      const offset = view.u32(16);
      if (offset < 32 || offset >= frame.size)
        throw malformedCommand(
          at,
          "fileset entry string offset",
          "Mach-O fileset entry string offset is invalid",
        );
      filesetStringStartsAfterHeader = offset === 32;
      const entryId = await readString(
        at + offset,
        frame.size - offset,
        "Mach-O fileset entry string",
      );
      const reserved = view.u32(20);
      if (reserved !== 0)
        throw malformedCommand(
          at + 28,
          "fileset entry reserved field",
          `Mach-O fileset entry reserved field is ${String(reserved)}, not zero`,
        );
      fileset = {
        address: view.word(0, 64),
        fileOffset: view.word(8, 64),
        entryId,
        reserved,
      };
      filesetStringEnd = offset + entryId.byteLength + 1;
    }
    let uuid: Uint8Array | undefined;
    if (frame.command === LC.UUID) {
      if (frame.size < 24)
        throw malformedCommand(
          at,
          "UUID command",
          "Mach-O UUID command is truncated",
        );
      uuid = Uint8Array.from(await exact(at + 8, 16));
    }
    let entrypoint: MachoCommandNames["commands"][number]["entrypoint"];
    if (frame.command === LC.MAIN) {
      if (frame.size < 24)
        throw malformedCommand(
          at,
          "entrypoint command",
          "Mach-O entrypoint command is truncated",
        );
      const bytes = await exact(at + 8, 16);
      const view = machoWordReader(bytes, table.littleEndian);
      entrypoint = {
        offset: view.word(0, 64),
        stackSize: view.word(8, 64),
      };
    }
    let build: MachoCommandNames["commands"][number]["build"];
    if (frame.command === LC.BUILD_VERSION) {
      if (frame.size < 24)
        throw malformedCommand(
          at,
          "build version command",
          "Mach-O build version command is truncated",
        );
      const header = await exact(at + 8, 16);
      const view = machoWordReader(header, table.littleEndian);
      const toolCount = view.u32(12);
      if (toolCount > Math.floor((frame.size - 24) / 8))
        throw malformedCommand(
          at,
          "build tool table",
          "Mach-O build tool table is truncated",
        );
      if (toolCount > maximumRecords - records)
        throw loadCommandLimit(maximumRecords, "records");
      chargeProjection(toolCount, PROJECTED_CHILD_BYTES);
      records += toolCount;
      const tools: { tool: number; version: number }[] = [];
      for (let i = 0; i < toolCount; i++) {
        const tool = await exact(at + 24 + i * 8, 8);
        const toolView = machoWordReader(tool, table.littleEndian);
        tools.push({
          tool: toolView.u32(0),
          version: toolView.u32(4),
        });
      }
      build = {
        platform: view.u32(0),
        minimumOs: view.u32(4),
        sdk: view.u32(8),
        tools,
      };
    }
    const fullyDecoded =
      (linkerOptions !== undefined &&
        frame.size ===
          12 +
            linkerOptions.reduce(
              (total, option) => total + option.byteLength + 1,
              0,
            )) ||
      (note !== undefined && frame.size === 40) ||
      (fileset !== undefined &&
        filesetStringStartsAfterHeader &&
        filesetStringEnd === frame.size) ||
      (fixedNames !== undefined && frame.size === 8 + fixedNames.length * 4) ||
      (uuid !== undefined && frame.size === 24) ||
      (entrypoint !== undefined && frame.size === 24) ||
      legacyBuild !== undefined ||
      (segmentWide !== null &&
        sections !== undefined &&
        frame.size ===
          (segmentWide ? 72 : 56) +
            sections.length * (segmentWide ? 80 : 68)) ||
      (build !== undefined && frame.size === 24 + build.tools.length * 8);
    let rawSha256: string | null = null;
    if (!fullyDecoded && frame.size <= maximumStringBytes) {
      const digest = createHash("sha256");
      for (let position = 0; position < frame.size;) {
        const length = Math.min(64 * 1024, frame.size - position);
        digest.update(await exact(at + position, length));
        position += length;
      }
      rawSha256 = digest.digest("hex");
    }
    commands.push({
      index: frame.index,
      command: frame.command,
      offset: frame.offset,
      size: frame.size,
      fullyDecoded,
      rawSha256,
      ...(fixedFields === undefined ? {} : { fixedFields }),
      ...(segmentName === undefined ||
      sections === undefined ||
      segmentFacts === undefined
        ? {}
        : { segmentName, segment: segmentFacts, sections }),
      ...(commandString === undefined ? {} : { commandString }),
      ...(commandStringOffset === undefined ? {} : { commandStringOffset }),
      ...(dylib === undefined ? {} : { dylib }),
      ...(legacyBuild === undefined ? {} : { legacyBuild }),
      ...(linkerOptions === undefined ? {} : { linkerOptions }),
      ...(note === undefined ? {} : { note }),
      ...(fileset === undefined ? {} : { fileset }),
      ...(prebound === undefined ? {} : { prebound }),
      ...(fvmlib === undefined ? {} : { fvmlib }),
      ...(fvmfile === undefined ? {} : { fvmfile }),
      ...(uuid === undefined ? {} : { uuid }),
      ...(entrypoint === undefined ? {} : { entrypoint }),
      ...(build === undefined ? {} : { build }),
    });
  }
  const end = cursor.finish();
  if (!end.ok) throw malformedInput("macho", end.error);
  return {
    sliceSize: imageSize,
    header: {
      wide: table.wide,
      littleEndian: table.littleEndian,
      cpuType: table.identity.cpuType,
      cpuSubtype: table.identity.cpuSubtype,
      fileType: table.fileType,
      flags: table.flags,
    },
    commands,
  };
};
