import type {
  BinaryTarget,
  MipsElfMetadata,
} from "../domain/binaryTargetTypes.js";
import {
  ghidraMipsGnuAttributesUnsupportedReason,
  ghidraMipsIncompleteDeclarationsReason,
} from "./GhidraMipsProfile.js";

export const isGhidraPspTarget = (target: BinaryTarget): boolean =>
  target.kind === "executable" &&
  target.format === "elf" &&
  target.architecture === "mips" &&
  target.mips !== undefined &&
  (target.mips.flags & 0x00ff0000) === 0x00a20000;

export const ghidraPspUnsupportedReason = (
  metadata: MipsElfMetadata,
): string | null => {
  const gnuAttributesReason =
    ghidraMipsGnuAttributesUnsupportedReason(metadata);
  if (gnuAttributesReason !== null) return gnuAttributesReason;
  if (metadata.gnuAttributes?.msa === 1)
    return "The GNU MIPS MSA ABI attribute declares the 128-bit MSA vector ABI, which the PSP Allegrex profile does not support; Allegrex vector behavior is VFPU, not MSA.";
  const incomplete = ghidraMipsIncompleteDeclarationsReason(metadata);
  if (incomplete !== null) return incomplete;
  if (metadata.elfClass !== 32 || metadata.byteOrder !== "little")
    return "The PSP Allegrex profile requires little-endian ELF32.";
  if (metadata.type !== 2)
    return "The PSP Allegrex profile supports static ET_EXEC only; PRX, shared and relocatable images require separate verification.";
  if (metadata.flags !== 0x10a23001)
    return "The PSP Allegrex profile requires the verified PSPSDK ELF declaration 0x10a23001; other ISA/ABI/ASE flags are not inferred.";
  const abi = metadata.abiFlags;
  if (abi === undefined || abi === null)
    return "The PSP Allegrex profile requires an inspected separate MIPS ABI flags record; missing declarations are not inferred.";
  if (
    abi.version !== 0 ||
    abi.isaLevel !== 2 ||
    abi.isaRevision !== 0 ||
    abi.gprSize !== 1 ||
    abi.cpr1Size !== 1 ||
    abi.cpr2Size !== 0 ||
    abi.fpAbi !== 2 ||
    abi.isaExtension !== 0 ||
    abi.ases !== 0 ||
    abi.flags1 !== 1 ||
    abi.flags2 !== 0
  )
    return "The separate MIPS ABI flags record does not match the verified PSP MIPS-II/32-bit/single-float declaration; other versions, register modes and extension flags require separate verification.";
  return null;
};

export const GHIDRA_PSP_LIMITATIONS = [
  "PSP/Allegrex analysis uses the caller-installed ghidra-allegrex extension. ELF declarations and selected instruction checks are not proof of runtime semantics.",
  "ghidra-allegrex does not model VFPU prefix effects completely in decompiled output. Verify vector behavior independently; pseudocode is not an execution oracle.",
  "This PSP profile covers static ELF32 ET_EXEC only. PRX relocations, PBP/ISO containers, live overlays and PSP emulation are outside this verified lane.",
] as const;
