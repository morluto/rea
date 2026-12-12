import { BinaryReader, hasElfMagic } from "./binaryContainer.js";
import { formatBinaryGuid } from "./binaryGuid.js";
import {
  resolveMappedFileOffset,
  type FileMapping,
  type ZeroFillMapping,
} from "./virtualFileMapping.js";
import {
  PE_CODEVIEW_PREFIX_BYTES,
  type ArmElfMetadata,
  type BinaryArchitecture,
  type ElfFamilyMetadata,
  type HeaderArchitecture,
  type LoongArchElfMetadata,
  type MipsElfMetadata,
  type PeCodeViewPath,
  type PeCodeViewRecord,
  type RiscvElfMetadata,
  type UniversalMachOSlice,
  type UniversalMachOSliceIdentity,
  type XtensaElfMetadata,
} from "./binaryTargetTypes.js";
import { err, ok, type Result } from "./result.js";
import {
  PE_MAX_DATA_DIRECTORIES,
  peOptionalHeaderReadBytes,
  readPeOptionalHeaderFixedFields,
  readPeOptionalHeaderIdentity,
  readPeOptionalHeaderDirectory,
  readPeOptionalHeaderStructure,
  type PeOptionalHeaderStructure,
} from "./peOptionalHeader.js";
import { readPeCoffHeader } from "./peCoffHeader.js";
import { readPeSectionHeader } from "./peSectionHeader.js";
import { isStrictUtf8 } from "./strictUtf8.js";
import { readElfFixedHeader } from "./elfFixedHeader.js";
import { loongarchAbiDeclaration } from "./loongarchAbi.js";
import {
  hasDosMzMagic,
  parseMzHeaderEvidence,
  type MzHeaderEvidence,
  type MzWindowsHeaderSignatureEvidence,
} from "./dosMz.js";
import {
  decodePeMachine,
  readPeOptionalHeader,
  type PeOptionalHeaderFacts,
} from "./peMachine.js";
import {
  classifyFatContainerEvidence,
  fatSliceOverlapReason,
  findOverlappingFatSlices,
  inspectFatSliceAlignment,
  readFatContainerHeader,
  readMachoHeaderPrefixFacts,
  validateFatSliceIdentity,
  type FatSliceDeclaration,
  type FatSliceHeaderEvidence,
} from "./apple/machoContainer.js";
import {
  machoCpuSubtypeBase,
  machoHostSubtypeRank,
} from "./apple/machoCpuIdentity.js";
import {
  MachoLoadCommandCursor,
  readMachoLoadCommandTableHeader,
  type MachoHeaderDeclarations,
} from "./apple/machoLoadCommands.js";

/** Format and architecture facts recovered from an executable header. */
export type ExecutableMetadata =
  | {
      readonly format: "elf";
      readonly architecture: "loongarch";
      readonly availableArchitectures: readonly "loongarch"[];
      readonly loongarch: LoongArchElfMetadata;
    }
  | {
      readonly format: "elf";
      readonly architecture: "mips";
      readonly availableArchitectures: readonly "mips"[];
      readonly mips: MipsElfMetadata;
    }
  | {
      readonly format: "elf";
      readonly architecture: "arm";
      readonly availableArchitectures: readonly "arm"[];
      readonly arm: ArmElfMetadata;
    }
  | {
      readonly format: "elf";
      readonly architecture: "riscv";
      readonly availableArchitectures: readonly "riscv"[];
      readonly riscv: RiscvElfMetadata;
    }
  | {
      readonly format: "elf";
      readonly architecture: "powerpc";
      readonly availableArchitectures: readonly "powerpc"[];
      readonly powerpc: ElfFamilyMetadata;
    }
  | {
      readonly format: "elf";
      readonly architecture: "hexagon";
      readonly availableArchitectures: readonly "hexagon"[];
    }
  | {
      readonly format: "elf";
      readonly architecture: "xtensa";
      readonly availableArchitectures: readonly "xtensa"[];
      readonly xtensa: XtensaElfMetadata;
    }
  | {
      readonly format: "mach-o";
      readonly architecture: "arm64_32";
      readonly availableArchitectures: readonly "arm64_32"[];
      readonly universalSlice?: never;
    }
  | {
      readonly format: "mach-o" | "dos-mz" | "dos-com";
      readonly architecture: HeaderArchitecture;
      readonly availableArchitectures: readonly HeaderArchitecture[];
      readonly universalSlice?: never;
    }
  | {
      readonly format: "mach-o-universal";
      readonly architecture: HeaderArchitecture;
      readonly availableArchitectures: readonly HeaderArchitecture[];
      readonly universalSlice: UniversalMachOSlice;
      readonly universalSlices: readonly UniversalMachOSliceIdentity[];
      readonly universalContainerKind: "fat32" | "fat64";
    }
  | {
      readonly format: "elf";
      readonly architecture: Exclude<HeaderArchitecture, "arm">;
      readonly availableArchitectures: readonly Exclude<
        HeaderArchitecture,
        "arm"
      >[];
    }
  | {
      readonly format: "pe";
      /** Original unsigned COFF machine, before CPU-family normalization. */
      readonly peMachine: number;
      readonly architecture: HeaderArchitecture;
      readonly availableArchitectures: readonly HeaderArchitecture[];
      readonly executableRole:
        | "application"
        | "shared-library"
        | "non-executable";
      readonly managed: boolean;
      readonly codeView?: PeCodeViewRecord;
    };

/** Fixed bytes through the end of the PE signature and COFF header. */
export const PE_RECORD_HEADER_BYTES = 24;
/** Bound the optional-header read used by structural PE admission. */
export const MAX_PE_OPTIONAL_HEADER_BYTES = 4096;

/**
 * Whether leading bytes begin an executable header family that
 * `parseExecutableHeader` interprets, whether or not that header is valid.
 */
export const claimsExecutableHeader = (
  bytes: Buffer,
  fileSize = bytes.length,
): boolean =>
  (bytes.length >= 4 &&
    (hasElfMagic(bytes) ||
      readMachoHeaderPrefixFacts(bytes).format !== null)) ||
  hasDosMzMagic(bytes) ||
  readFatContainerHeader(bytes, fileSize).state !== "not-fat";

/**
 * Parse supported executable headers without I/O. The caller supplies the host
 * architecture that FAT Mach-O slice selection prefers; a container without a
 * host slice selects its first declared supported slice.
 */
export const parseExecutableHeader = (
  bytes: Buffer,
  hostArchitecture: NodeJS.Architecture,
  fileSize = bytes.length,
  mzWindowsHeaderSignature?: MzWindowsHeaderSignatureEvidence,
  fatEvidence?: FatSliceHeaderEvidence,
): Result<ExecutableMetadata, string> => {
  if (hasElfMagic(bytes)) return parseElf(bytes, fileSize);
  if (hasDosMzMagic(bytes))
    return parseMzExecutableMetadata(
      bytes,
      parseMzHeaderEvidence(bytes, fileSize, mzWindowsHeaderSignature),
    );
  if (bytes.length < 8) return err("truncated or unsupported binary header");
  if (readMachoHeaderPrefixFacts(bytes).format !== null)
    return parseThinMachO(bytes, fileSize);
  const fatHeader =
    fatEvidence?.header ?? readFatContainerHeader(bytes, fileSize);
  if (fatHeader.state !== "not-fat")
    return parseFatMachO(bytes, hostArchitecture, fatHeader, fatEvidence);
  return err("unsupported binary format");
};

/**
 * The native executable format whose header structure decodes, whatever its
 * CPU: an ELF fixed header, or a thin Mach-O header whose load-command framing
 * walks within the retained bytes. `null` when the bytes claim neither; an
 * error when they claim one whose header target admission would also refuse.
 * Inventory classification uses this so a magic-only stub is not reported as
 * an executable the resolver then rejects. `architecture` is the CPU family
 * the header names, or null when REA does not decode that machine.
 */
export const readNativeHeaderFormat = (
  bytes: Buffer,
  fileSize = bytes.length,
): Result<
  {
    readonly format: "elf" | "mach-o";
    readonly architecture: BinaryArchitecture | null;
  } | null,
  string
> => {
  if (hasElfMagic(bytes)) {
    const header = readElfFixedHeader(bytes, fileSize);
    return header.ok
      ? ok({ format: "elf", architecture: header.value.architecture })
      : header;
  }
  if (readMachoHeaderPrefixFacts(bytes).format === null) return ok(null);
  const table = readMachoLoadCommandTableHeader(bytes, fileSize);
  if (!table.ok) return table;
  if (table.value === null) return err("unsupported Mach-O header");
  const framing = walkMachoCommandFraming(bytes, table.value);
  return framing.ok
    ? ok({
        format: "mach-o",
        architecture:
          machoBinaryArchitecture(table.value.identity.cpuType) ?? null,
      })
    : framing;
};

/**
 * Walk the load-command framing that `bytes` holds. Header-only callers may
 * retain a prefix; file-backed admission walks every remaining command header
 * through its bounded reader.
 */
const walkMachoCommandFraming = (
  bytes: Buffer,
  table: MachoHeaderDeclarations,
): Result<null, string> => {
  const commands = new MachoLoadCommandCursor(table);
  while (commands.nextOffset !== null) {
    const offset = table.headerSize + commands.nextOffset;
    if (
      offset + 8 > bytes.length &&
      commands.nextOffset + 8 <= table.commandBytes
    )
      return ok(null);
    const frame = commands.read(bytes.subarray(offset, offset + 8));
    if (!frame.ok) return frame;
  }
  return commands.finish();
};

/** CPU_TYPE_ARM64_32: AArch64 instructions with 32-bit pointers (watchOS). */
const CPU_TYPE_ARM64_32 = 0x0200000c;

const parseThinMachO = (
  bytes: Buffer,
  fileSize: number,
): Result<ExecutableMetadata, string> => {
  const table = readMachoLoadCommandTableHeader(bytes, fileSize);
  if (!table.ok) return table;
  if (table.value === null) return err("unsupported binary format");
  const { identity } = table.value;
  const architecture = machoBinaryArchitecture(identity.cpuType);
  if (architecture === undefined) return err("unsupported Mach-O architecture");
  const framing = walkMachoCommandFraming(bytes, table.value);
  if (!framing.ok) return framing;
  if (architecture === "arm64_32")
    return ok({
      format: "mach-o",
      architecture,
      availableArchitectures: [architecture],
    });
  return ok({
    format: "mach-o",
    architecture,
    availableArchitectures: [architecture],
  });
};

/** One FAT declaration whose CPU type is a supported Mach-O family. */
interface FatDeclaration {
  readonly architecture: HeaderArchitecture;
  readonly offset: number;
  readonly size: number;
  readonly cpuType: number;
  readonly cpuSubtype: number;
  readonly declaration: FatSliceDeclaration;
}

/** Validate container-level FAT framing (header, bounds, overlap, Mach-O identity) without selecting a slice. */
const validatedFatDeclarations = (
  bytes: Buffer,
  header: Exclude<
    ReturnType<typeof readFatContainerHeader>,
    { state: "not-fat" }
  >,
  fatEvidence?: FatSliceHeaderEvidence,
): Result<readonly FatDeclaration[], string> => {
  if (header.state === "needs-data")
    return err("truncated or invalid FAT architecture table");
  if (header.state === "malformed" || header.state === "truncated")
    return err(header.reason);
  const identityError = fatIdentityError(
    bytes,
    header,
    fatEvidence?.sliceHeadersByOffset,
  );
  if (identityError !== null) return err(identityError);
  const overlap = findOverlappingFatSlices(header.slices);
  if (overlap !== null) return err(fatSliceOverlapReason(overlap));
  return ok(
    header.slices.flatMap((declaration) => {
      const architecture = machArchitecture(declaration.cpuType);
      return architecture === undefined
        ? []
        : [
            {
              architecture,
              offset: declaration.offset,
              size: declaration.size,
              cpuType: declaration.cpuType,
              cpuSubtype: declaration.cpuSubtype,
              declaration,
            },
          ];
    }),
  );
};

const declaredFamilies = (
  declarations: readonly FatDeclaration[],
): HeaderArchitecture[] => [
  ...new Set(declarations.map(({ architecture }) => architecture)),
];

/**
 * The supported CPU families a validated FAT Mach-O table declares, or null for
 * a non-FAT input. Unlike header parsing, it selects no slice, so it can show
 * that a table excludes a host even when no slice is selectable.
 */
export const readFatArchitectureFamilies = (
  bytes: Buffer,
  fileSize = bytes.length,
): Result<readonly HeaderArchitecture[], string> | null => {
  const header = readFatContainerHeader(bytes, fileSize);
  if (header.state === "not-fat") return null;
  const declarations = validatedFatDeclarations(bytes, header);
  return declarations.ok
    ? ok(declaredFamilies(declarations.value))
    : declarations;
};

const parseFatMachO = (
  bytes: Buffer,
  host: NodeJS.Architecture,
  header: Exclude<
    ReturnType<typeof readFatContainerHeader>,
    { state: "not-fat" }
  >,
  fatEvidence?: FatSliceHeaderEvidence,
): Result<ExecutableMetadata, string> => {
  const validated = validatedFatDeclarations(bytes, header, fatEvidence);
  if (!validated.ok) return validated;
  const declarations = validated.value;
  // Prefer the slice the host would load; a malformed host slice is an error.
  // Several slices of that family use subtype preference, not table order.
  // Capability variants of the winning base follow FAT order, which is the
  // slice codesign's family selector names. Identical subtypes, or a tie
  // between different unlisted bases, are ambiguous. A container without a
  // host slice still declares its images, so select the first foreign family
  // declared once. A foreign family declared more than once, such as arm64
  // and arm64e on an Intel host, has no provider-neutral choice.
  const preferred = fatHostArchitecture(host);
  const hostChoice = selectHostFatSlice(declarations, preferred);
  if (hostChoice?.ambiguous === true)
    return err(
      `FAT binary declares several ${preferred} slices; no slice was selected`,
    );
  const hostSlice = hostChoice?.slice;
  const unambiguous = declarations.filter(
    ({ architecture }) =>
      declarations.filter((other) => other.architecture === architecture)
        .length === 1,
  );
  const candidates = hostSlice === undefined ? unambiguous : [hostSlice];
  const selected = candidates.find(
    ({ architecture, size }) =>
      size >= (architecture === "arm64" || architecture === "x86_64" ? 32 : 28),
  );
  if (selected === undefined) {
    const first = candidates[0];
    if (first !== undefined)
      return err(
        `FAT slice for ${first.architecture} is shorter than its Mach-O header`,
      );
    return err(
      declarations.length === 0
        ? "FAT binary declares no supported Mach-O architecture"
        : `FAT binary has no ${host} slice and no foreign architecture declared exactly once`,
    );
  }
  const alignmentIssue = inspectFatSliceAlignment(selected.declaration);
  if (alignmentIssue !== null) return err(alignmentIssue.detail);
  const sliceIdentityError = fatSliceIdentityError(
    bytes,
    selected.declaration,
    fatEvidence?.sliceHeadersByOffset,
  );
  if (sliceIdentityError !== null) return err(sliceIdentityError);
  return ok({
    format: "mach-o-universal",
    architecture: selected.architecture,
    availableArchitectures: declaredFamilies(declarations),
    universalSlice: { offset: selected.offset, size: selected.size },
    universalSlices:
      header.state === "parsed"
        ? header.slices.map(({ offset, size, cpuType, cpuSubtype }) => ({
            offset,
            size,
            cpuType,
            cpuSubtype,
          }))
        : [],
    universalContainerKind:
      header.state === "parsed" && header.wide ? "fat64" : "fat32",
  });
};

/**
 * The host slice, or an ambiguity when several host slices share the best
 * rank without a single codesign selector.
 */
const selectHostFatSlice = (
  declarations: readonly FatDeclaration[],
  preferred: HeaderArchitecture | undefined,
):
  | { readonly slice?: FatDeclaration; readonly ambiguous: boolean }
  | undefined => {
  if (preferred === undefined) return undefined;
  const hostSlices = declarations.filter(
    ({ architecture }) => architecture === preferred,
  );
  const only = hostSlices[0];
  if (hostSlices.length === 0 || only === undefined) return undefined;
  if (hostSlices.length === 1) return { slice: only, ambiguous: false };
  let bestRank = Number.POSITIVE_INFINITY;
  const winners: FatDeclaration[] = [];
  for (const slice of hostSlices) {
    const rank = machoHostSubtypeRank(slice.cpuType, slice.cpuSubtype);
    if (rank < bestRank) {
      bestRank = rank;
      winners.length = 0;
      winners.push(slice);
    } else if (rank === bestRank) winners.push(slice);
  }
  const first = winners[0];
  if (first === undefined) return { ambiguous: true };
  if (winners.length === 1) return { slice: first, ambiguous: false };
  const base = machoCpuSubtypeBase(first.cpuSubtype);
  if (winners.some((slice) => machoCpuSubtypeBase(slice.cpuSubtype) !== base))
    return { ambiguous: true };
  // A repeated full subtype is still ambiguous, even beside a distinct
  // capability variant of the same base.
  const subtypes = new Set<number>();
  for (const slice of winners) {
    if (subtypes.has(slice.cpuSubtype)) return { ambiguous: true };
    subtypes.add(slice.cpuSubtype);
  }
  if (subtypes.size < 2) return { ambiguous: true };
  return { slice: first, ambiguous: false };
};

const fatSliceIdentityError = (
  bytes: Buffer,
  declaration: FatSliceDeclaration,
  sliceHeadersByOffset?: ReadonlyMap<
    number,
    ReturnType<typeof readMachoHeaderPrefixFacts>
  >,
): string | null => {
  let facts: ReturnType<typeof readMachoHeaderPrefixFacts> | undefined;
  if (sliceHeadersByOffset?.has(declaration.offset)) {
    facts = sliceHeadersByOffset.get(declaration.offset);
  } else if (
    declaration.size >= 12 &&
    declaration.offset <= bytes.length - 12
  ) {
    facts = readMachoHeaderPrefixFacts(
      bytes.subarray(declaration.offset, declaration.offset + 12),
    );
  }
  const identity = facts?.identity;
  if (identity === null || identity === undefined)
    return `FAT architecture ${declaration.index} thin Mach-O CPU identity is outside the bounded header`;
  return validateFatSliceIdentity(declaration, identity);
};

const fatHostArchitecture = (
  host: NodeJS.Architecture,
): HeaderArchitecture | undefined => {
  switch (host) {
    case "arm64":
      return "arm64";
    case "x64":
      return "x86_64";
    case "ia32":
      return "x86";
    case "arm":
      return "arm";
    default:
      return undefined;
  }
};

const fatIdentityError = (
  bytes: Buffer,
  header: Extract<
    ReturnType<typeof readFatContainerHeader>,
    { state: "parsed" }
  >,
  sliceHeadersByOffset?: ReadonlyMap<
    number,
    ReturnType<typeof readMachoHeaderPrefixFacts>
  >,
): string | null => {
  const identity = classifyFatContainerEvidence(
    header,
    bytes,
    sliceHeadersByOffset,
    { ignoreAlignmentIssues: true },
  );
  if (identity.state === "needs-slice-header")
    return "FAT slice identity is outside the bounded prefix";
  if (identity.state === "not-mach-o") return "unsupported binary format";
  if (identity.state === "failed") return identity.failure.detail;
  return null;
};

const parseElf = (
  bytes: Buffer,
  fileSize: number,
): Result<ExecutableMetadata, string> => {
  const fixedHeader = readElfFixedHeader(bytes, fileSize);
  if (!fixedHeader.ok) return fixedHeader;
  const {
    elfClass,
    byteOrder,
    architecture,
    machine,
    type,
    flags,
    headerSize,
  } = fixedHeader.value;
  if (architecture === null)
    return err(`unsupported ELF architecture: e_machine ${String(machine)}`);
  if (
    architecture === "loongarch" ||
    architecture === "mips" ||
    architecture === "riscv" ||
    architecture === "powerpc" ||
    architecture === "arm"
  ) {
    const metadata: ElfFamilyMetadata = {
      elfClass,
      byteOrder,
      type,
      flags,
    };
    if (architecture === "loongarch")
      return ok({
        format: "elf",
        architecture,
        availableArchitectures: [architecture],
        loongarch: { ...metadata, ...loongarchAbiDeclaration(flags) },
      });
    if (architecture === "powerpc")
      return ok({
        format: "elf",
        architecture,
        availableArchitectures: [architecture],
        powerpc: metadata,
      });
    return architecture === "mips"
      ? ok({
          format: "elf",
          architecture,
          availableArchitectures: [architecture],
          mips: metadata,
        })
      : architecture === "riscv"
        ? ok({
            format: "elf",
            architecture,
            availableArchitectures: [architecture],
            riscv: metadata,
          })
        : ok({
            format: "elf",
            architecture,
            availableArchitectures: [architecture],
            arm: { ...metadata, headerSize },
          });
  }
  if (architecture === "hexagon")
    return ok({
      format: "elf",
      architecture,
      availableArchitectures: [architecture],
    });
  // Header facts only; target resolution adds what `.xtensa.info` declares.
  if (architecture === "xtensa")
    return ok({
      format: "elf",
      architecture,
      availableArchitectures: [architecture],
      xtensa: { elfClass, byteOrder, type, flags },
    });
  return ok({
    format: "elf",
    architecture,
    availableArchitectures: [architecture],
  });
};

/** Select executable metadata from the reader's completed MZ observations. */
export const parseMzExecutableMetadata = (
  bytes: Buffer,
  evidence: MzHeaderEvidence,
): Result<ExecutableMetadata, string> => {
  const { windowsHeader } = evidence;
  if (
    windowsHeader.state === "header-needed" ||
    windowsHeader.state === "signature-needed"
  )
    return err(
      "Windows new-header pointer or signature is outside the bounded prefix",
    );
  if (windowsHeader.state === "candidate")
    return err("MZ Windows new-header candidate is unresolved");
  if (windowsHeader.state === "declared") {
    const { offset } = windowsHeader;
    if (offset > bytes.length - 24)
      return err("invalid or truncated Windows executable header in MZ image");
    if (["NE", "LE", "LX"].includes(windowsHeader.signature))
      return err(
        `unsupported ${windowsHeader.signature} executable in MZ image`,
      );
    if (windowsHeader.signature !== "PE")
      return err("invalid or truncated Windows executable header in MZ image");
    const codeView = parsePeCodeViewFromBuffer(bytes, offset);
    const parsed = parsePeRecordFacts(bytes.subarray(offset), codeView);
    return parsed.ok ? ok(parsed.value.metadata) : parsed;
  }
  const parsed = evidence.declarations;
  return parsed.ok
    ? ok({
        format: "dos-mz",
        architecture: "x86",
        availableArchitectures: ["x86"],
      })
    : parsed;
};

interface PeRecordStructure {
  readonly machine: number;
  readonly characteristics: number;
  readonly optionalHeader: PeOptionalHeaderStructure;
}

/** Parse the CPU-agnostic PE structure needed by inventory classification. */
export const parsePeRecordStructure = (
  record: Buffer,
): Result<
  PeRecordStructure,
  | {
      readonly kind: "incomplete";
      readonly requiredBytes: number;
      readonly message: string;
    }
  | { readonly kind: "malformed"; readonly message: string }
> => {
  if (record.length < PE_RECORD_HEADER_BYTES)
    return err({
      kind: "incomplete",
      requiredBytes: PE_RECORD_HEADER_BYTES,
      message: "invalid or truncated PE header",
    });
  if (record.toString("binary", 0, 4) !== "PE\u0000\u0000")
    return err({
      kind: "malformed",
      message: "invalid or truncated PE header",
    });
  const coff = readPeCoffHeader(record.subarray(4, PE_RECORD_HEADER_BYTES));
  if (!coff.ok)
    return err({
      kind: "malformed",
      message: "invalid or truncated PE header",
    });
  const { machine, optionalHeaderSize, characteristics } = coff.value;
  const available = record.length - PE_RECORD_HEADER_BYTES;
  const optionalLength = Math.min(
    peOptionalHeaderReadBytes(optionalHeaderSize, available),
    MAX_PE_OPTIONAL_HEADER_BYTES,
  );
  const optionalHeader = record.subarray(
    PE_RECORD_HEADER_BYTES,
    PE_RECORD_HEADER_BYTES + optionalLength,
  );
  const parsed = readPeOptionalHeaderStructure(optionalHeader);
  if (!parsed.ok) {
    if (parsed.error.reason === "unsupported-magic")
      return err({ kind: "malformed", message: parsed.error.message });
    let requiredOptionalBytes = 2;
    if (parsed.error.reason === "truncated-fixed-fields") {
      const identity = readPeOptionalHeaderIdentity(optionalHeader);
      requiredOptionalBytes =
        identity.ok && identity.value.bits === 64 ? 112 : 96;
    } else if (parsed.error.reason === "truncated-directory-table") {
      const fixed = readPeOptionalHeaderFixedFields(optionalHeader);
      if (fixed.ok && optionalHeader.length >= fixed.value.directoryOffset) {
        const count = Math.min(
          new BinaryReader(optionalHeader, true, "pe").u32(
            fixed.value.directoryCountOffset,
          ),
          PE_MAX_DATA_DIRECTORIES,
        );
        requiredOptionalBytes = fixed.value.directoryOffset + count * 8;
      } else {
        requiredOptionalBytes = fixed.ok ? fixed.value.directoryOffset : 112;
      }
    }
    return err({
      kind: "incomplete",
      requiredBytes: PE_RECORD_HEADER_BYTES + requiredOptionalBytes,
      message: parsed.error.message,
    });
  }
  return ok({ machine, characteristics, optionalHeader: parsed.value });
};

/** Admit a bounded PE record, using its parsed structure when already available. */
export const parsePeRecordFacts = (
  record: Buffer | PeRecordStructure,
  codeView: PeCodeViewRecord | undefined,
): Result<
  {
    readonly metadata: ExecutableMetadata;
    readonly optionalHeader: PeOptionalHeaderFacts;
  },
  string
> => {
  const structure = Buffer.isBuffer(record)
    ? parsePeRecordStructure(record)
    : ok(record);
  if (!structure.ok) return err(structure.error.message);
  const {
    machine: machineType,
    characteristics,
    optionalHeader,
  } = structure.value;
  const facts = readPeOptionalHeader(optionalHeader, machineType);
  if (!facts.ok) return err(facts.error.message);
  if (facts.value.machine === null)
    return err(
      decodePeMachine(machineType) === undefined
        ? `unsupported PE architecture (COFF machine 0x${machineType.toString(16).padStart(4, "0")})`
        : "unsupported PE architecture",
    );
  const { architecture } = facts.value.machine;
  return ok({
    optionalHeader: facts.value,
    metadata: {
      format: "pe",
      peMachine: machineType,
      architecture,
      availableArchitectures: [architecture],
      executableRole:
        (characteristics & 0x0002) === 0
          ? "non-executable"
          : (characteristics & 0x2000) === 0
            ? "application"
            : "shared-library",
      managed: facts.value.managed,
      ...(codeView !== undefined ? { codeView } : {}),
    },
  });
};

/** Parse CodeView record data (RSDS or NB10) from raw data bytes. */
export const parseCodeViewData = (
  buffer: Buffer,
  sizeOfData: number,
): PeCodeViewRecord | undefined => {
  if (sizeOfData < 16 || buffer.length < 16) return undefined;
  const magic = buffer.subarray(0, 4).toString("binary");
  const pathOffset = magic === "RSDS" ? 24 : magic === "NB10" ? 16 : undefined;
  if (
    pathOffset === undefined ||
    sizeOfData <= pathOffset ||
    buffer.length <= pathOffset
  )
    return undefined;
  const end = buffer
    .subarray(0, Math.min(sizeOfData, PE_CODEVIEW_PREFIX_BYTES))
    .indexOf(0, pathOffset);
  if (end <= pathOffset) return undefined;
  const reader = new BinaryReader(buffer, true, "pe");
  const path = decodeCodeViewPath(buffer.subarray(pathOffset, end), magic);
  if (magic === "RSDS") {
    const guid = formatBinaryGuid(reader, 4);
    const age = reader.u32(20);
    return { ...path, guid, age };
  }
  return { ...path, guid: null, age: reader.u32(12) };
};

const decodeCodeViewPath = (bytes: Buffer, magic: string): PeCodeViewPath => {
  // Microsoft's locator reads RSDS as UTF-8 and NB10 in the active ANSI code
  // page. Without that code page, only ASCII NB10 text is unambiguous.
  const textAvailable =
    magic === "RSDS" ? isStrictUtf8(bytes) : bytes.every((byte) => byte < 0x80);
  if (!textAvailable)
    return {
      pdbPath: null,
      pdbFileName: null,
      pdbPathBytesHex: bytes.toString("hex"),
    };
  const pdbPath = bytes.toString("utf8");
  return { pdbPath, pdbFileName: pdbPath.split(/[/\\]/u).at(-1) ?? pdbPath };
};

/** Locate the debug directory RVA and size from a PE optional header. */
export const peDebugDirectoryEntry = (
  optionalHeader: Buffer,
):
  | {
      readonly debugRva: number;
      readonly debugSize: number;
      readonly sizeOfHeaders: number;
    }
  | undefined => {
  const fixed = readPeOptionalHeaderFixedFields(optionalHeader);
  if (!fixed.ok) return undefined;
  const observed = readPeOptionalHeaderDirectory(
    optionalHeader,
    fixed.value,
    6,
  );
  if (observed.state !== "present") return undefined;
  const { address: debugRva, size: debugSize } = observed.directory;
  if (debugRva === 0 || debugSize < 28) return undefined;
  return { debugRva, debugSize, sizeOfHeaders: fixed.value.sizeOfHeaders };
};

/** Translate an RVA using declared section content, excluding raw alignment padding. */
export const peRvaToFileOffset = (
  rva: number,
  sectionTable: Buffer,
  numberOfSections: number,
  sizeOfHeaders: number,
  size = 1,
): number | undefined => {
  const mappings: FileMapping[] = [
    { address: 0n, offset: 0, size: sizeOfHeaders },
  ];
  const zeroFills: ZeroFillMapping[] = [];
  for (let index = 0; index < numberOfSections; index += 1) {
    const offset = index * 40;
    const parsed = readPeSectionHeader(
      sectionTable.subarray(offset, offset + 40),
    );
    if (!parsed.ok) return undefined;
    const section = parsed.value;
    const address = BigInt(section.virtual_address);
    if (section.size > 0)
      mappings.push({
        address,
        offset: section.offset,
        size: section.size,
      });
    if (section.virtual_size > section.raw_size)
      zeroFills.push({
        address: address + BigInt(section.raw_size),
        size: BigInt(section.virtual_size - section.raw_size),
      });
  }
  const mapped = resolveMappedFileOffset(
    mappings,
    BigInt(rva),
    size,
    zeroFills,
  );
  return mapped.ok ? mapped.value : undefined;
};

const PE_DEBUG_ENTRY_BYTES = 28;

/** A CodeView declaration remains observable even when its payload has no usable file range. */
export function* peCodeViewDirectoryEntries(
  directory: Buffer,
  sectionTable: Buffer,
  numberOfSections: number,
  sizeOfHeaders: number,
): Generator<{
  readonly fileOffset: number | undefined;
  readonly declaredSize: number;
}> {
  const reader = new BinaryReader(directory, true, "pe");
  for (
    let offset = 0;
    offset + PE_DEBUG_ENTRY_BYTES <= directory.length;
    offset += PE_DEBUG_ENTRY_BYTES
  ) {
    if (reader.u32(offset + 12) !== 2) continue;
    const declaredSize = reader.u32(offset + 16);
    if (declaredSize < 16) {
      yield { fileOffset: undefined, declaredSize };
      continue;
    }
    const rawPointer = reader.u32(offset + 24);
    const fileOffset =
      rawPointer !== 0
        ? rawPointer
        : peRvaToFileOffset(
            reader.u32(offset + 20),
            sectionTable,
            numberOfSections,
            sizeOfHeaders,
            Math.min(declaredSize, PE_CODEVIEW_PREFIX_BYTES),
          );
    yield { fileOffset, declaredSize };
  }
}

/** Parse CodeView metadata from a bounded in-memory PE image buffer. */
export const parsePeCodeViewFromBuffer = (
  fileBytes: Buffer,
  peOffset: number,
): PeCodeViewRecord | undefined => {
  const result = inspectPeCodeViewFromBuffer(fileBytes, peOffset);
  return result.ok ? result.value : undefined;
};

type PeCodeViewInspection = Result<
  PeCodeViewRecord | undefined,
  { readonly kind: "incomplete"; readonly message: string }
>;

const PE_DEBUG_READ_BYTES = PE_DEBUG_ENTRY_BYTES * 1024;

/** Interpret one PE debug directory independently of the read adapter. */
function* inspectPeCodeViewSteps(
  size: number,
  peOffset: number,
): Generator<
  { readonly offset: number; readonly length: number },
  PeCodeViewInspection,
  Buffer
> {
  const incomplete = (message: string) =>
    err({ kind: "incomplete" as const, message });
  if (size < peOffset + 24) return incomplete("Truncated PE header.");
  const coffHeader = yield { offset: peOffset + 4, length: 20 };
  const coff = readPeCoffHeader(coffHeader);
  if (!coff.ok) return incomplete(coff.error.message);
  const { sectionCount: numberOfSections, optionalHeaderSize } = coff.value;
  if (optionalHeaderSize > 4096 || size < peOffset + 24 + optionalHeaderSize)
    return incomplete(
      "PE optional header is truncated or exceeds the parsing allowance.",
    );
  const optionalHeader =
    optionalHeaderSize === 0
      ? Buffer.alloc(0)
      : yield { offset: peOffset + 24, length: optionalHeaderSize };
  const fixed = readPeOptionalHeaderFixedFields(optionalHeader);
  if (!fixed.ok) return incomplete(fixed.error.message);
  const observed = readPeOptionalHeaderDirectory(
    optionalHeader,
    fixed.value,
    6,
  );
  if (observed.state === "absent") return ok(undefined);
  if (observed.state !== "present")
    return incomplete("Truncated PE debug directory declaration.");
  const { address: debugRva, size: debugSize } = observed.directory;
  if (debugRva === 0 && debugSize === 0) return ok(undefined);
  if (
    debugRva === 0 ||
    debugSize < PE_DEBUG_ENTRY_BYTES ||
    debugSize % PE_DEBUG_ENTRY_BYTES !== 0
  )
    return incomplete("Invalid PE debug directory declaration.");
  const { sizeOfHeaders } = fixed.value;
  const sectionTableOffset = peOffset + 24 + optionalHeaderSize;
  const sectionTableSize = numberOfSections * 40;
  if (size < sectionTableOffset + sectionTableSize)
    return incomplete("Truncated PE section table.");
  const sectionTable =
    sectionTableSize === 0
      ? Buffer.alloc(0)
      : yield { offset: sectionTableOffset, length: sectionTableSize };
  const debugFileOffset = peRvaToFileOffset(
    debugRva,
    sectionTable,
    numberOfSections,
    sizeOfHeaders,
    Math.min(debugSize, 4096),
  );
  if (debugFileOffset === undefined || size < debugFileOffset + debugSize)
    return incomplete("PE debug directory is unmapped or truncated.");
  let sawCodeView = false;
  for (
    let directoryOffset = 0;
    directoryOffset < debugSize;
    directoryOffset += PE_DEBUG_READ_BYTES
  ) {
    const length = Math.min(PE_DEBUG_READ_BYTES, debugSize - directoryOffset);
    const directory = yield {
      offset: debugFileOffset + directoryOffset,
      length,
    };
    if (directory.length !== length)
      return incomplete("PE debug directory is unmapped or truncated.");
    for (const { fileOffset, declaredSize } of peCodeViewDirectoryEntries(
      directory,
      sectionTable,
      numberOfSections,
      sizeOfHeaders,
    )) {
      sawCodeView = true;
      if (
        fileOffset === undefined ||
        size - fileOffset < Math.min(declaredSize, 24)
      )
        continue;
      const data = yield {
        offset: fileOffset,
        length: Math.min(
          declaredSize,
          PE_CODEVIEW_PREFIX_BYTES,
          size - fileOffset,
        ),
      };
      const parsed = parseCodeViewData(data, declaredSize);
      if (parsed !== undefined) return ok(parsed);
    }
  }
  return sawCodeView
    ? incomplete("PE CodeView records could not be decoded completely.")
    : ok(undefined);
}

/** Distinguish absent CodeView records from incomplete bounded parsing. */
export const inspectPeCodeViewFromBuffer = (
  fileBytes: Buffer,
  peOffset: number,
): PeCodeViewInspection => {
  const steps = inspectPeCodeViewSteps(fileBytes.length, peOffset);
  let next = steps.next();
  while (!next.done) {
    const { offset, length } = next.value;
    next = steps.next(fileBytes.subarray(offset, offset + length));
  }
  return next.value;
};

/** Inspect CodeView with bounded positional reads. */
export const inspectPeCodeViewFromReader = async (
  source: {
    readonly size: number;
    readonly readRange: (offset: number, length: number) => Promise<Buffer>;
  },
  peOffset: number,
): Promise<PeCodeViewInspection> => {
  const steps = inspectPeCodeViewSteps(source.size, peOffset);
  let next = steps.next();
  while (!next.done) {
    const { offset, length } = next.value;
    next = steps.next(await source.readRange(offset, length));
  }
  return next.value;
};

/** CPU family a Mach-O cpu type names, or undefined when it names none here. */
export const machoBinaryArchitecture = (
  cpu: number,
): HeaderArchitecture | "arm64_32" | undefined =>
  cpu === CPU_TYPE_ARM64_32 ? "arm64_32" : machArchitecture(cpu);

const machArchitecture = (cpu: number): HeaderArchitecture | undefined => {
  switch (cpu) {
    case 7:
      return "x86";
    case 0x01000007:
      return "x86_64";
    case 12:
      return "arm";
    case 0x0100000c:
      return "arm64";
  }
  return undefined;
};
