import type { GhidraLanguageOverride } from "../config/ghidraLanguageOverride.js";
import type {
  BinaryTarget,
  ElfFamilyMetadata,
} from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";

export const GHIDRA_POWERPC_LANGUAGE: GhidraLanguageOverride = {
  languageId: "PowerPC:BE:32:default",
  compilerSpecId: "default",
};

export const GHIDRA_POWERPC64_LANGUAGES: Readonly<
  Record<ElfFamilyMetadata["byteOrder"], GhidraLanguageOverride>
> = {
  little: { languageId: "PowerPC:LE:64:A2ALT", compilerSpecId: "default" },
  big: { languageId: "PowerPC:BE:64:A2ALT", compilerSpecId: "default" },
};

const ET_EXEC = 2;
const EF_PPC64_ABI = 0x3;
const PPC64_ELFV2 = 2;

const powerPc64UnsupportedReason = (
  metadata: ElfFamilyMetadata,
): string | null => {
  if ((metadata.flags & EF_PPC64_ABI) !== PPC64_ELFV2)
    return "This Ghidra PPC64 lane supports the ELFv2 ABI only (e_flags ABI version 2); ELFv1 function descriptors and an undeclared ABI need separate verification.";
  if ((metadata.flags & ~EF_PPC64_ABI) !== 0)
    return "PPC64 e_flags declares bits outside the ABI version that this lane has not verified.";
  if (metadata.type !== ET_EXEC)
    return "This Ghidra PPC64 lane supports ET_EXEC only; relocatable objects, shared objects and position-independent executables need separate load verification.";
  return null;
};

export const ghidraPowerPcUnsupportedReason = (
  target: BinaryTarget,
): string | null => {
  if (target.kind !== "executable" || target.architecture !== "powerpc")
    return null;
  const missingMetadata =
    "PowerPC analysis requires ELF header metadata; a family name alone does not select a processor variant.";
  if (target.format !== "elf") return missingMetadata;
  const metadata = target.powerpc;
  if (metadata === undefined) return missingMetadata;
  if (metadata.elfClass === 64) return powerPc64UnsupportedReason(metadata);
  if (metadata.byteOrder !== "big")
    return "This Ghidra PowerPC lane supports big-endian ELF32 only; little-endian PowerPC needs separate verification.";
  if (metadata.type !== ET_EXEC)
    return "This Ghidra PowerPC lane supports ET_EXEC only; relocatable objects and shared images need separate load verification.";
  if ((metadata.flags & 0x80000000) !== 0)
    return "EF_PPC_EMB declares an embedded PowerPC variant that needs a separately supported processor profile.";
  return null;
};

export const ghidraPowerPcLanguage = (
  target: BinaryTarget,
): GhidraLanguageOverride | undefined => {
  if (target.kind !== "executable" || target.architecture !== "powerpc")
    return undefined;
  const metadata = target.format === "elf" ? target.powerpc : undefined;
  return metadata?.elfClass === 64
    ? GHIDRA_POWERPC64_LANGUAGES[metadata.byteOrder]
    : GHIDRA_POWERPC_LANGUAGE;
};

export const ghidraPowerPcProfileParameters = (
  target: BinaryTarget,
): Readonly<Record<string, JsonValue>> => {
  if (
    target.kind !== "executable" ||
    target.architecture !== "powerpc" ||
    target.format !== "elf" ||
    target.powerpc === undefined
  )
    return {};
  return {
    powerpc_elf: {
      elf_class: target.powerpc.elfClass,
      byte_order: target.powerpc.byteOrder,
      type: target.powerpc.type,
      flags: target.powerpc.flags,
    },
    powerpc_support_lane:
      target.powerpc.elfClass === 64
        ? "elf64-elfv2-exec-isa3"
        : "elf32-be-exec-generic",
  };
};
