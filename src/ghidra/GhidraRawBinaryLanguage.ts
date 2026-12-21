import type {
  ArchitectureVariant,
  RawEntryIsaMode,
} from "../domain/architectureVariant.js";
import type {
  RawBinaryLoad,
  RawBinaryTarget,
} from "../domain/binaryTargetTypes.js";
import type { ProviderLanguageSelection } from "../domain/providerLanguage.js";
import { isLegacyRawLoad } from "../domain/rawBinary.js";

export interface GhidraRawBinaryLanguage {
  readonly languageId: string;
  readonly compilerSpecId: string;
  readonly defaultAddressSpace?: "ram" | "RAM" | "CODE";
}

export const GHIDRA_VARIANT_LANGUAGES = {
  "armv6-m": "ARM:LE:32:Cortex",
  "armv7-m": "ARM:LE:32:Cortex",
  "armv7e-m": "ARM:LE:32:Cortex",
  "armv8-m.base": "ARM:LE:32:v8-m",
  "armv8-m.main": "ARM:LE:32:v8-m",
  "armv8.1-m.main": "ARM:LE:32:v8-m",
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

export const GHIDRA_PROCESSOR_LABELS_NOT_APPLIED = "not-applied";

export const ghidraVariantProcessorLabels = (
  variant: ArchitectureVariant | undefined,
): typeof GHIDRA_PROCESSOR_LABELS_NOT_APPLIED | undefined =>
  variant === undefined ? undefined : GHIDRA_PROCESSOR_LABELS_NOT_APPLIED;

export const ghidraRawProcessorLabels = (
  load: RawBinaryLoad,
): typeof GHIDRA_PROCESSOR_LABELS_NOT_APPLIED | undefined =>
  load.providerLanguage === undefined
    ? ghidraVariantProcessorLabels(load.architectureVariant)
    : GHIDRA_PROCESSOR_LABELS_NOT_APPLIED;

export const ghidraRawBinaryLanguage = (
  target: RawBinaryTarget,
): GhidraRawBinaryLanguage => {
  if (target.architecture === undefined)
    return {
      languageId: target.rawLoad.providerLanguage.languageId,
      compilerSpecId: target.rawLoad.providerLanguage.compilerSpecId,
    };
  const variant = target.rawLoad.architectureVariant;
  if (variant !== undefined)
    return {
      languageId: GHIDRA_VARIANT_LANGUAGES[variant],
      compilerSpecId: "default",
      defaultAddressSpace: "ram",
    };
  switch (target.architecture) {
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
  "Little-endian generic Ghidra languages are used for x86, x86_64, arm, arm64, and NMOS 6502; m68k uses the big-endian 68000 default language, which decodes the 68040 superset; 8051 uses the big-endian 16-bit MCS-51 default language with CODE as its default space. Big-endian ARM, the 65C02 and 65816, separate 68020, 68030, CPU32 or ColdFire languages, and the 80251, 80390, MX51 and CIP-51 variants are not families. ARM M-profile code needs architecture_variant, which names only ARM M profiles; provider_language can select another Ghidra language, unverified.";

const callerLanguageLimitation = (
  selection: ProviderLanguageSelection,
): string =>
  `The caller selected the Ghidra language ${selection.languageId} with compiler spec ${selection.compilerSpecId} (verification: unverified). REA checked that the installation defines it, that the image fits its declared address size, and that its default address space is byte-addressed and its only loaded space, but not that it decodes this image. Entry alignment is left to the language's decoder.`;

export const ghidraRawBinaryLimitations = (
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
        load.providerLanguage !== undefined
          ? callerLanguageLimitation(load.providerLanguage)
          : load.architectureVariant === undefined
            ? GENERIC_RAW_LANGUAGES
            : `The caller-named ${load.architectureVariant} variant is decoded with ${language.languageId} in Thumb state. The decoder does not refuse instructions that this profile lacks, and floating-point and TrustZone state are not modeled.`,
        ...(load.architectureVariant === undefined
          ? []
          : GHIDRA_VARIANT_LIMITATIONS[load.architectureVariant]),
        ...(load.entrySource.kind === "vector-table"
          ? [
              `The entry is the Reset vector ${load.entrySource.resetVector} read from the vector table at ${load.entrySource.address}, with bit 0 cleared. The initial stack pointer ${load.entrySource.initialStackPointer} is recorded and not validated.`,
            ]
          : []),
        load.providerLanguage === undefined
          ? "Only the file is mapped. SRAM, peripheral and system blocks are not created; Ghidra's processor-defined vector labels are not applied, so vectors other than Reset are neither labels nor entries; and reset, memory-mapped I/O, and boot sequences are not emulated."
          : "Only the file is mapped, in the language's default address space. Ghidra's processor-defined labels and entries are not applied, and reset, memory-mapped I/O, and boot sequences are not emulated.",
      ];
