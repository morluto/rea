import type { GhidraLanguageOverride } from "../config/ghidraLanguageOverride.js";
import type {
  BinaryTarget,
  ElfFamilyMetadata,
} from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";

const ET_EXEC = 2;

const EF_TRICORE_V1_1 = 0x8000_0000;
const EF_TRICORE_V1_2 = 0x4000_0000;
const EF_TRICORE_V1_3 = 0x2000_0000;
const EF_TRICORE_PCP2 = 0x0200_0000;
const EF_TRICORE_PCP = 0x0100_0000;
const EF_TRICORE_V1_3_1 = 0x0080_0000;
const EF_TRICORE_V1_6 = 0x0040_0000;
const EF_TRICORE_V1_6_1 = 0x0020_0000;
const EF_TRICORE_V1_6_2 = 0x0010_0000;

const EF_TRICORE_CORE_MASK =
  (EF_TRICORE_V1_1 |
    EF_TRICORE_V1_2 |
    EF_TRICORE_V1_3 |
    EF_TRICORE_V1_3_1 |
    EF_TRICORE_V1_6 |
    EF_TRICORE_V1_6_1 |
    EF_TRICORE_V1_6_2) >>>
  0;
const EF_TRICORE_PCP_MASK = (EF_TRICORE_PCP | EF_TRICORE_PCP2) >>> 0;
const KNOWN_TRICORE_EFLAGS_MASK =
  (EF_TRICORE_CORE_MASK | EF_TRICORE_PCP_MASK) >>> 0;

interface TriCoreVariantMapping {
  readonly languageId: string;
  readonly lane: string;
}

const TRICORE_CORE_VARIANTS = new Map<number, TriCoreVariantMapping>([
  [0, { languageId: "tricore:LE:32:default", lane: "elf32-le-exec-generic" }],
  [
    EF_TRICORE_V1_1,
    { languageId: "tricore:LE:32:default", lane: "elf32-le-exec-v1.1" },
  ],
  [
    EF_TRICORE_V1_2,
    { languageId: "tricore:LE:32:default", lane: "elf32-le-exec-v1.2" },
  ],
  [
    EF_TRICORE_V1_3,
    { languageId: "tricore:LE:32:tc176x", lane: "elf32-le-exec-v1.3-tc176x" },
  ],
  [
    EF_TRICORE_V1_3_1,
    {
      languageId: "tricore:LE:32:tc172x",
      lane: "elf32-le-exec-v1.3.1-tc172x",
    },
  ],
  [
    EF_TRICORE_V1_6,
    { languageId: "tricore:LE:32:tc29x", lane: "elf32-le-exec-v1.6-tc29x" },
  ],
  [
    EF_TRICORE_V1_6_1,
    { languageId: "tricore:LE:32:tc29x", lane: "elf32-le-exec-v1.6.1-tc29x" },
  ],
  [
    EF_TRICORE_V1_6_2,
    { languageId: "tricore:LE:32:default", lane: "elf32-le-exec-v1.6.2" },
  ],
]);

const validateTriCoreFlags = (rawFlags: number): string | null => {
  const uFlags = rawFlags >>> 0;
  if ((uFlags & ~KNOWN_TRICORE_EFLAGS_MASK) >>> 0 !== 0) {
    return "TriCore e_flags declares processor or ABI bits outside the verified EABI v1.1..v1.6.2 and PCP masks (for example, unverified TriCore v1.8 / TC4xx extensions).";
  }
  const pcpBits = (uFlags & EF_TRICORE_PCP_MASK) >>> 0;
  if (pcpBits === EF_TRICORE_PCP_MASK) {
    return "TriCore e_flags sets both EF_TRICORE_PCP and EF_TRICORE_PCP2 simultaneously.";
  }
  const coreBits = (uFlags & EF_TRICORE_CORE_MASK) >>> 0;
  if (!TRICORE_CORE_VARIANTS.has(coreBits)) {
    return "TriCore e_flags sets multiple mutually exclusive EABI core architecture flags.";
  }
  return null;
};

/** Keep family recognition separate from the bounded Ghidra TriCore lane. */
export const ghidraTriCoreUnsupportedReason = (
  target: BinaryTarget,
): string | null => {
  if (target.kind !== "executable" || target.architecture !== "tricore") {
    return null;
  }
  const missingMetadata =
    "Infineon TriCore analysis requires ELF32 header metadata; a family name alone does not select a processor variant.";
  if (target.format !== "elf" || target.tricore === undefined) {
    return missingMetadata;
  }
  const metadata = target.tricore;
  if (metadata.elfClass !== 32) {
    return "This Ghidra TriCore lane supports 32-bit ELF32 only.";
  }
  if (metadata.byteOrder !== "little") {
    return "This Ghidra TriCore lane supports little-endian ELF32 only.";
  }
  if (metadata.type !== ET_EXEC) {
    return "This Ghidra TriCore lane supports ET_EXEC firmware images only; relocatable objects and position-independent images need separate load verification.";
  }
  return validateTriCoreFlags(metadata.flags);
};

const triCoreMapping = (metadata: ElfFamilyMetadata): TriCoreVariantMapping => {
  const coreBits = ((metadata.flags >>> 0) & EF_TRICORE_CORE_MASK) >>> 0;
  return (
    TRICORE_CORE_VARIANTS.get(coreBits) ?? {
      languageId: "tricore:LE:32:default",
      lane: "elf32-le-exec-generic",
    }
  );
};

/**
 * Explicit Ghidra TriCore language and `default` compiler specification.
 * Ghidra's `tricore.opinion` declares `compilerSpecID="gcc"` whereas
 * `tricore.ldefs` defines only `id="default"`, so pinning `default` here is
 * required for headless import unless `REA_GHIDRA_LANGUAGE_ID` overrides it.
 */
export const ghidraTriCoreLanguage = (
  target: BinaryTarget,
): GhidraLanguageOverride | undefined => {
  if (
    target.kind !== "executable" ||
    target.architecture !== "tricore" ||
    target.format !== "elf" ||
    target.tricore === undefined ||
    ghidraTriCoreUnsupportedReason(target) !== null
  ) {
    return undefined;
  }
  return {
    languageId: triCoreMapping(target.tricore).languageId,
    compilerSpecId: "default",
  };
};

/** Commit observed TriCore ELF class, byte order, type, and EABI flags. */
export const ghidraTriCoreProfileParameters = (
  target: BinaryTarget,
): Readonly<Record<string, JsonValue>> => {
  if (
    target.kind !== "executable" ||
    target.architecture !== "tricore" ||
    target.format !== "elf" ||
    target.tricore === undefined
  ) {
    return {};
  }
  return {
    tricore_elf: {
      elf_class: target.tricore.elfClass,
      byte_order: target.tricore.byteOrder,
      type: target.tricore.type,
      flags: target.tricore.flags >>> 0,
    },
    tricore_support_lane: triCoreMapping(target.tricore).lane,
  };
};
