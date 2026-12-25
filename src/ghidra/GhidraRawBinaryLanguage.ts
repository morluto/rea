import {
  ARCHITECTURE_VARIANTS,
  type ArchitectureVariant,
  type RawEntryIsaMode,
} from "../domain/architectureVariant.js";
import type { RawBinaryLoad } from "../domain/binaryTargetTypes.js";
import {
  isLegacyRawLoad,
  type RawBinaryAdmission,
} from "../domain/rawBinary.js";

export interface GhidraRawBinaryLanguage {
  readonly languageId: string;
  readonly compilerSpecId: "default" | "gcc";
  readonly defaultAddressSpace: "ram" | "RAM" | "CODE";
}

export const GHIDRA_VARIANT_LANGUAGES = {
  "armv6-m": "ARM:LE:32:Cortex",
  "armv7-m": "ARM:LE:32:Cortex",
  "armv7e-m": "ARM:LE:32:Cortex",
  "armv8-m.base": "ARM:LE:32:v8-m",
  "armv8-m.main": "ARM:LE:32:v8-m",
  "armv8.1-m.main": "ARM:LE:32:v8-m",
  "sh-1": "SuperH:BE:32:SH-1",
  "sh-2": "SuperH:BE:32:SH-2",
  "sh-2e": "SuperH:BE:32:SH-2A",
  "sh-2a": "SuperH:BE:32:SH-2A",
} as const satisfies Record<ArchitectureVariant, string>;

const GHIDRA_LOW_OVERHEAD_LOOPS =
  "Ghidra 12.2 decodes the ARMv8.1-M low-overhead-loop branches WLS and LE, but their targets can be wrong and LE has no fall-through, so code after such a loop may be left undisassembled.";

export const GHIDRA_VARIANT_LIMITATIONS = {
  "armv6-m": [],
  "armv7-m": [],
  "armv7e-m": [],
  "armv8-m.base": [],
  "armv8-m.main": [],
  "armv8.1-m.main": [GHIDRA_LOW_OVERHEAD_LOOPS],
  "sh-1": [],
  "sh-2": [
    "Ghidra's SH-2 decoder has no FPU instructions; SH-2E code that uses the FPU needs architecture_variant sh-2e.",
  ],
  "sh-2e": [
    "SH-2E is decoded with Ghidra's SH-2A language, the only SuperH language with FPU instructions. It also decodes SH-2A-only instructions and double-precision FPU forms, which an SH-2E does not execute.",
  ],
  "sh-2a": [],
} as const satisfies Record<ArchitectureVariant, readonly string[]>;

export const GHIDRA_RAW_ENTRY_CONTEXT = {
  thumb: {
    register: "TMode",
    value: "0x1",
    commitment: "thumb-tmode-1-before-analysis",
  },
} as const satisfies Record<
  RawEntryIsaMode,
  {
    readonly register: string;
    readonly value: string;
    readonly commitment: string;
  }
>;

export const GHIDRA_SH_CODE_POINTER_SEEDING = "sh-prologue-pointers-v1";

export const ghidraRawCodePointerSeeding = (
  architecture: RawBinaryAdmission["architecture"],
): typeof GHIDRA_SH_CODE_POINTER_SEEDING | undefined =>
  architecture === "superh" ? GHIDRA_SH_CODE_POINTER_SEEDING : undefined;

export const GHIDRA_SH_CODE_POINTER_SEEDING_LIMITATION =
  "Before analysis, functions were seeded at in-image code pointers (aligned, even longwords of at least 0x100) whose targets begin with sts.l pr,@-r15 or mov.l rM,@-r15. This heuristic can miss tasks with other prologues, and a data longword that happens to point at such a word becomes a function.";

export const GHIDRA_PROCESSOR_LABELS_NOT_APPLIED = "not-applied";

export const ghidraVariantProcessorLabels = (
  variant: ArchitectureVariant | undefined,
): typeof GHIDRA_PROCESSOR_LABELS_NOT_APPLIED | undefined =>
  variant === undefined ? undefined : GHIDRA_PROCESSOR_LABELS_NOT_APPLIED;

export const ghidraRawBinaryLanguage = (
  architecture: RawBinaryAdmission["architecture"],
  variant?: ArchitectureVariant,
): GhidraRawBinaryLanguage => {
  if (variant !== undefined)
    return {
      languageId: GHIDRA_VARIANT_LANGUAGES[variant],
      compilerSpecId: "default",
      defaultAddressSpace: "ram",
    };
  switch (architecture) {
    case "6502":
      return {
        languageId: "6502:LE:16:default",
        compilerSpecId: "default",
        defaultAddressSpace: "RAM",
      };
    case "8051":
      return {
        languageId: "8051:BE:16:default",
        compilerSpecId: "default",
        defaultAddressSpace: "CODE",
      };
    case "m68k":
      return {
        languageId: "68000:BE:32:default",
        compilerSpecId: "default",
        defaultAddressSpace: "ram",
      };
    case "superh":
      return {
        languageId: "SuperH:BE:32:SH-2",
        compilerSpecId: "default",
        defaultAddressSpace: "ram",
      };
    case "x86":
      return {
        languageId: "x86:LE:32:default",
        compilerSpecId: "gcc",
        defaultAddressSpace: "ram",
      };
    case "x86_64":
      return {
        languageId: "x86:LE:64:default",
        compilerSpecId: "gcc",
        defaultAddressSpace: "ram",
      };
    case "arm":
      return {
        languageId: "ARM:LE:32:v7",
        compilerSpecId: "default",
        defaultAddressSpace: "ram",
      };
    case "arm64":
      return {
        languageId: "AARCH64:LE:64:v8A",
        compilerSpecId: "default",
        defaultAddressSpace: "ram",
      };
  }
};

const GENERIC_RAW_LANGUAGES =
  "Little-endian generic Ghidra languages are used for x86, x86_64, arm, arm64, and NMOS 6502; m68k uses the big-endian 68000 default language, which decodes the 68040 superset; 8051 uses the big-endian 16-bit MCS-51 default language with CODE as its default space; superh uses big-endian SH-2. Big-endian ARM, the 65C02 and 65816, separate 68020, 68030, CPU32 or ColdFire languages, and the 80251, 80390, MX51 and CIP-51 variants are not offered. ARM M-profile and SuperH SH-1, SH-2E and SH-2A code needs architecture_variant.";

export const ghidraRawBinaryLimitations = (
  load: RawBinaryLoad,
  language: GhidraRawBinaryLanguage,
  architecture: RawBinaryAdmission["architecture"],
): string[] => [
  ...ghidraRawLoadLimitations(load, language),
  ...(ghidraRawCodePointerSeeding(architecture) !== undefined
    ? [GHIDRA_SH_CODE_POINTER_SEEDING_LIMITATION]
    : []),
];

const ghidraRawLoadLimitations = (
  load: RawBinaryLoad,
  language: GhidraRawBinaryLanguage,
): string[] =>
  isLegacyRawLoad(load)
    ? [
        "Headerless raw-binary analysis uses the caller-supplied architecture and entry address; file offset 0 is mapped at that address. Headers are not discovered from file bytes.",
        GENERIC_RAW_LANGUAGES,
        "Static analysis does not emulate reset vectors, memory-mapped I/O, or firmware boot sequences.",
      ]
    : [
        `Headerless raw-binary analysis maps file offset 0 at ${load.baseAddress} and seeds the entry ${load.entryPoint}. Headers are not discovered from file bytes.`,
        load.architectureVariant === undefined
          ? GENERIC_RAW_LANGUAGES
          : ARCHITECTURE_VARIANTS[load.architectureVariant].architecture ===
              "arm"
            ? `The caller-named ${load.architectureVariant} variant is decoded with ${language.languageId} in Thumb state. The decoder does not refuse instructions that this profile lacks, and floating-point and TrustZone state are not modeled.`
            : `The caller-named ${load.architectureVariant} variant is decoded with ${language.languageId}. The decoder does not refuse instructions that this profile lacks, and on-chip peripherals, cache and FPU state are not modeled.`,
        ...(load.architectureVariant === undefined
          ? []
          : GHIDRA_VARIANT_LIMITATIONS[load.architectureVariant]),
        ...(load.entrySource.kind === "vector-table"
          ? [
              `The entry is the Reset vector ${load.entrySource.resetVector} read from the vector table at ${load.entrySource.address}${
                load.entryIsaMode === "thumb" ? ", with bit 0 cleared" : ""
              }. The initial stack pointer ${load.entrySource.initialStackPointer} is recorded and not validated.`,
            ]
          : []),
        "Only the file is mapped. SRAM, peripheral and system blocks are not created; Ghidra's processor-defined vector labels are not applied, so vectors other than Reset are neither labels nor entries; and reset, memory-mapped I/O, and boot sequences are not emulated.",
      ];
