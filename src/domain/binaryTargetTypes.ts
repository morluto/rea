import type { AnalysisDatabaseEngine } from "./analysisDatabase.js";
import type { PsxExeLoad } from "./psxExeAdmission.js";
import type { DolHeader } from "./gamecubeDol.js";
import type {
  ArchitectureVariant,
  RawEntryIsaMode,
} from "./architectureVariant.js";
import type { TargetFormatsOfKind } from "./targetFormats.js";
import type { TargetFunctionBounds } from "./functionBounds.js";
import type { JvmClassMetadata } from "./formatMetadata/jvmClassMetadata.js";
import type { BundleExecutableSelection } from "./apple/bundleExecutableProvenance.js";
import {
  EF_MIPS_32BITMODE,
  EF_MIPS_ABI,
  EF_MIPS_ABI2,
  EF_MIPS_ABI_ON32,
  EF_MIPS_ARCH,
  EF_MIPS_ARCH_1,
  EF_MIPS_ARCH_32,
  EF_MIPS_ARCH_32R2,
  EF_MIPS_ARCH_ASE,
  EF_MIPS_FP64,
  EF_MIPS_MACH,
  EF_MIPS_NAN2008,
} from "./mipsElfFlags.js";

/** Provider-neutral CPU families detected from headers or explicitly selected raw loads. */
export const BINARY_ARCHITECTURES = [
  "x86",
  "x86_64",
  "arm",
  "arm64",
  "arm64_32",
  "mips",
  "6502",
  "riscv",
  "powerpc",
  "m68k",
  "hexagon",
  "xtensa",
  "8051",
] as const;
export type BinaryArchitecture = (typeof BINARY_ARCHITECTURES)[number];

export const RAW_ONLY_ARCHITECTURES = [
  "6502",
  "m68k",
  "8051",
] as const satisfies readonly BinaryArchitecture[];
export type RawOnlyArchitecture = (typeof RAW_ONLY_ARCHITECTURES)[number];

export interface ElfFamilyMetadata {
  readonly elfClass: 32 | 64;
  readonly byteOrder: "little" | "big";
  readonly type: number;
  readonly flags: number;
  readonly hasInterpreter?: boolean;
}

export interface RawBinaryLoad {
  readonly baseAddress: string;
  readonly architectureVariant?: ArchitectureVariant;
  readonly entryPoint: string;
  readonly entryIsaMode?: RawEntryIsaMode;
  readonly entrySource: RawBinaryEntrySource;
}

export type RawBinaryEntrySource =
  | { readonly kind: "caller" }
  | {
      readonly kind: "vector-table";
      readonly address: string;
      readonly resetVector: string;
      readonly initialStackPointer: string;
    };

export const PE_CODEVIEW_PREFIX_BYTES = 4096;

export type PeCodeViewPath =
  | {
      readonly pdbPath: string;
      readonly pdbFileName: string;
    }
  | {
      readonly pdbPath: null;
      readonly pdbFileName: null;
      readonly pdbPathBytesHex: string;
    };

export type PeCodeViewRecord = PeCodeViewPath & {
  readonly guid: string | null;
  readonly age: number;
};

export const ELF_METADATA_ARCHITECTURES = [
  "mips",
  "riscv",
  "powerpc",
  "xtensa",
] as const satisfies readonly BinaryArchitecture[];

export const HEADER_ARCHITECTURE_EXCLUSIONS = [
  ...ELF_METADATA_ARCHITECTURES,
  ...RAW_ONLY_ARCHITECTURES,
  "hexagon",
  "arm64_32",
] as const satisfies readonly BinaryArchitecture[];

export type HeaderArchitecture = Exclude<
  BinaryArchitecture,
  (typeof HEADER_ARCHITECTURE_EXCLUSIONS)[number]
>;

export type MipsElfLimitation =
  | {
      readonly kind: "truncated_section_table";
      readonly offset: number;
      readonly examined: number;
      readonly declared: number;
      readonly message: string;
    }
  | {
      readonly kind: "unexamined_declarations";
      readonly message: string;
    };

export const mipsLimitationMessages = (
  limitations?: readonly MipsElfLimitation[],
): readonly string[] =>
  (limitations ?? []).map((limitation) => limitation.message);

const MIPS_ET_EXEC = 2;

export const isRecordlessLegacyMipsExecHeader = (
  metadata: ElfFamilyMetadata,
): boolean => {
  const { flags } = metadata;
  const arch = flags & EF_MIPS_ARCH;
  return (
    metadata.elfClass === 32 &&
    metadata.type === MIPS_ET_EXEC &&
    (arch === EF_MIPS_ARCH_1 ||
      arch === EF_MIPS_ARCH_32 ||
      arch === EF_MIPS_ARCH_32R2) &&
    (flags &
      (EF_MIPS_ARCH_ASE |
        EF_MIPS_MACH |
        EF_MIPS_ABI |
        EF_MIPS_ABI2 |
        EF_MIPS_ABI_ON32 |
        EF_MIPS_32BITMODE |
        EF_MIPS_FP64 |
        EF_MIPS_NAN2008)) ===
      0
  );
};

export interface MipsElfMetadata extends ElfFamilyMetadata {
  readonly abiFlags?: MipsAbiFlags | null;
  readonly gnuAttributes?: MipsGnuAttributes | null;
  readonly limitations?: readonly MipsElfLimitation[];
  readonly sharedLoad?:
    | {
        readonly status: "complete";
        readonly relocationCount: number;
        readonly declaresPie?: true;
        readonly declaresSoname?: true;
        readonly relocationTypes: readonly number[];
        readonly symbolRelativeCount: number;
        readonly loadAddresses: readonly {
          readonly headerIndex: number;
          readonly virtualAddress: number;
        }[];
        readonly prelinkBase: number | null;
      }
    | { readonly status: "unavailable"; readonly reason: string };
}

export interface ArmElfMetadata extends ElfFamilyMetadata {
  readonly headerSize: number;
  readonly cpuArch?: number | null;
  readonly cpuArchProfile?: string | null;
  readonly extensions?: readonly ArmIsaExtensionDeclaration[];
  readonly limitations?: readonly string[];
}

export interface ArmIsaExtensionDeclaration {
  readonly tag: number;
  readonly value: number;
}

export interface RiscvElfMetadata extends ElfFamilyMetadata {
  readonly isa?: RiscvIsaDeclaration;
  readonly sectionOverlap?: ElfSectionOverlap;
}

export interface ElfSectionExtent {
  readonly index: number;
  readonly name: string | null;
  readonly address: string;
  readonly size: string;
}

export interface ElfSectionWitness extends ElfSectionExtent {
  readonly nobits: boolean;
  readonly executable: boolean;
}

export type ElfSectionOverlap =
  | { readonly status: "none" }
  | {
      readonly status: "code-reservation";
      readonly code: ElfSectionExtent & { readonly offset: string };
      readonly reservation: ElfSectionExtent;
    }
  | {
      readonly status: "unsupported";
      readonly witnesses: readonly [ElfSectionWitness, ElfSectionWitness];
    }
  | { readonly status: "unavailable"; readonly reason: string };

export type RiscvIsaDeclaration =
  | {
      readonly status: "declared";
      readonly arch: string;
      readonly xlen: 32 | 64;
      readonly base: "i" | "e";
      readonly extensions: readonly string[];
    }
  | { readonly status: "absent" }
  | {
      readonly status: "unavailable";
      readonly reason: string;
      readonly arch?: string;
    };

export interface MipsAbiFlags {
  readonly version: number;
  readonly isaLevel: number;
  readonly isaRevision: number;
  readonly gprSize: number;
  readonly cpr1Size: number;
  readonly cpr2Size: number;
  readonly fpAbi: number;
  readonly isaExtension: number;
  readonly ases: number;
  readonly flags1: number;
  readonly flags2: number;
}

export interface MipsGnuAttributes {
  readonly fpAbi: number | null;
  readonly msa: number | null;
}

export interface XtensaElfMetadata
  extends ElfFamilyMetadata, Partial<XtensaInfoDeclarations> {}

export interface XtensaInfoDeclarations {
  readonly abi: XtensaAbiDeclaration;
  readonly literals: XtensaLiteralDeclaration;
}

export type XtensaAbiDeclaration =
  | { readonly status: "declared"; readonly abi: "windowed" | "call0" }
  | XtensaInfoUndeclared;

export type XtensaLiteralDeclaration =
  | {
      readonly status: "declared";
      readonly literals: "pc-relative" | "absolute";
    }
  | XtensaInfoUndeclared;

export type XtensaInfoUndeclared =
  | { readonly status: "unrecognized"; readonly value: string }
  | { readonly status: "absent" }
  | {
      readonly status: "unavailable";
      readonly reason: string;
      readonly limit?: XtensaInfoBound;
    };

export interface XtensaInfoBound {
  readonly boundary: "xtensa_info";
  readonly maximum_bytes: number;
  readonly declared_bytes: number;
  readonly runtime_override: false;
}

export interface UniversalMachOSlice {
  readonly offset: number;
  readonly size: number;
}

export interface UniversalMachOSliceIdentity extends UniversalMachOSlice {
  readonly cpuType: number;
  readonly cpuSubtype: number;
}

interface BinaryTargetIdentity {
  readonly path: string;
  readonly sourcePath?: string;
  readonly callerInputPath?: string;
  readonly artifactSelectedPath?: string;
  readonly bundleInfoPlist?: string;
  readonly bundleExecutableSelection?: BundleExecutableSelection;
  readonly functionBounds?: TargetFunctionBounds;
  readonly sha256: string;
}

type NonExecutableMetadata = {
  readonly architecture?: never;
  readonly availableArchitectures?: never;
  readonly executableRole?: never;
  readonly managed?: never;
};

type ExecutableTarget<
  Architecture extends BinaryArchitecture = HeaderArchitecture,
> = BinaryTargetIdentity & {
  readonly kind: "executable";
  readonly architecture: Architecture;
  readonly availableArchitectures: readonly Architecture[];
};

type ElfFamilyTarget<Architecture extends BinaryArchitecture> =
  ExecutableTarget<Architecture> & {
    readonly format: "elf";
    readonly executableRole?: never;
    readonly managed?: never;
  };

export interface MachODebugCompanion {
  readonly sourcePath: string;
  readonly memberPath: string;
  readonly memberSha256: string;
  readonly memberSizeBytes: number;
  readonly memberSlice?: UniversalMachOSlice;
  readonly uuid: string;
}

export type PsxExecutableTarget = BinaryTargetIdentity & {
  readonly kind: "executable";
  readonly format: "psx-exe";
  readonly architecture: "mips";
  readonly availableArchitectures: readonly ["mips"];
  readonly psx: PsxExeLoad;
  readonly executableRole?: never;
  readonly managed?: never;
};

export const isPsxExecutableTarget = (
  target: BinaryTarget,
): target is PsxExecutableTarget =>
  target.kind === "executable" && target.format === "psx-exe";

export type BinaryTarget =
  | PsxExecutableTarget
  | (ElfFamilyTarget<"mips"> & { readonly mips: MipsElfMetadata })
  | (ElfFamilyTarget<"arm"> & { readonly arm: ArmElfMetadata })
  | (ElfFamilyTarget<"riscv"> & { readonly riscv: RiscvElfMetadata })
  | (ElfFamilyTarget<"powerpc"> & {
      readonly powerpc: ElfFamilyMetadata;
    })
  | ElfFamilyTarget<"hexagon">
  | (ElfFamilyTarget<"xtensa"> & {
      readonly xtensa: XtensaElfMetadata;
    })
  | (BinaryTargetIdentity & {
      readonly kind: "executable";
      readonly format: "mach-o";
      readonly architecture: "arm64_32";
      readonly availableArchitectures: readonly "arm64_32"[];
      readonly universalSlice?: never;
      readonly executableRole?: never;
      readonly managed?: never;
      readonly debugCompanion?: MachODebugCompanion;
    })
  | (ExecutableTarget & {
      readonly format: "mach-o";
      readonly universalSlice?: never;
      readonly executableRole?: never;
      readonly managed?: never;
      readonly debugCompanion?: MachODebugCompanion;
    })
  | (ExecutableTarget & {
      readonly format: "dos-mz" | "dos-com";
      readonly universalSlice?: never;
      readonly executableRole?: never;
      readonly managed?: never;
    })
  | (ExecutableTarget & {
      readonly format: "mach-o-universal";
      readonly universalSlice: UniversalMachOSlice;
      readonly universalSlices?: readonly UniversalMachOSliceIdentity[];
      readonly universalContainerKind?: "fat32" | "fat64";
      readonly executableRole?: never;
      readonly managed?: never;
      readonly debugCompanion?: MachODebugCompanion;
    })
  | (BinaryTargetIdentity & {
      readonly kind: "executable";
      readonly format: "elf";
      readonly architecture: Exclude<HeaderArchitecture, "arm">;
      readonly availableArchitectures: readonly Exclude<
        HeaderArchitecture,
        "arm"
      >[];
      readonly executableRole?: never;
      readonly managed?: never;
    })
  | (BinaryTargetIdentity & {
      readonly kind: "executable";
      readonly format: "raw-binary";
      readonly architecture: HeaderArchitecture | RawOnlyArchitecture;
      readonly availableArchitectures: readonly (
        | HeaderArchitecture
        | RawOnlyArchitecture
      )[];
      readonly rawLoad: RawBinaryLoad;
      readonly executableRole?: never;
      readonly managed?: never;
    })
  | (BinaryTargetIdentity & {
      readonly kind: "executable";
      readonly format: "gamecube-dol";
      readonly architecture: "powerpc";
      readonly availableArchitectures: readonly ["powerpc"];
      readonly byteOrder: "big";
      readonly bits: 32;
      readonly entryPoint: string;
      readonly entryPointSource: "dol-header";
      readonly dol: DolHeader;
      readonly executableRole?: never;
      readonly managed?: never;
    })
  | (ExecutableTarget & {
      readonly format: "pe";
      readonly peMachine?: number;
      readonly executableRole:
        | "application"
        | "shared-library"
        | "non-executable";
      readonly managed: boolean;
      readonly codeView?: PeCodeViewRecord;
    })
  | (BinaryTargetIdentity &
      NonExecutableMetadata & {
        readonly kind: "database";
        readonly format: "analysis-database";
        readonly databaseEngine: AnalysisDatabaseEngine | null;
      })
  | (BinaryTargetIdentity &
      NonExecutableMetadata & {
        readonly kind: "archive";
        readonly format: Exclude<
          TargetFormatsOfKind<"archive">,
          "esp-flash-image"
        >;
      })
  | (BinaryTargetIdentity &
      NonExecutableMetadata & {
        readonly kind: "archive";
        readonly format: "esp-flash-image";
        readonly espFlash: EspFlashTargetSelection;
      })
  | (BinaryTargetIdentity &
      NonExecutableMetadata & {
        readonly kind: "artifact";
        readonly format: Exclude<TargetFormatsOfKind<"artifact">, "jvm-class">;
      })
  | (BinaryTargetIdentity &
      NonExecutableMetadata & {
        readonly kind: "artifact";
        readonly format: "jvm-class";
        readonly jvmClass: JvmClassMetadata;
      });

export interface EspFlashTargetSelection {
  readonly selected: boolean;
  readonly flashOffset: number | null;
  readonly partitionTableOffset: number | null;
}

export const isMachOFormat = (
  format: unknown,
): format is "mach-o" | "mach-o-universal" =>
  format === "mach-o" || format === "mach-o-universal";

export const isPeFormat = (format: unknown): format is "pe" => format === "pe";

export const artifactTargetSelectedPath = (target: BinaryTarget): string =>
  target.kind === "archive" || target.kind === "artifact"
    ? (target.artifactSelectedPath ?? target.sourcePath ?? target.path)
    : (target.sourcePath ?? target.path);
