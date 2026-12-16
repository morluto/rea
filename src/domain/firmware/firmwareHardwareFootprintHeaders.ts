import { readUint32At } from "../binaryContainer.js";
import { decodeArmArVectorSlots } from "./firmwareArmArVector.js";
import {
  formatFootprintHex,
  type FootprintArchitecture,
  type FootprintArchitectureCandidate,
} from "./firmwareHardwareFootprint.js";
import { FOOTPRINT_CANDIDATE_SCORES } from "./firmwareHardwareFootprintCatalog.js";
import type { SvdIrqLookupEntry } from "./firmwareSvdInterrupts.js";
import { decodeArmMVectorSlots } from "./firmwareVectorTableParser.js";

const EMPTY_SVD_IRQ_MAP: ReadonlyMap<number, SvdIrqLookupEntry> = new Map();
const MAX_CORTEX_M_VECTOR_TABLE_BYTES = 1024;

/** Measure confirmed leading Cortex-M vector-slot bytes so vector addresses are not scanned as Thumb instructions. */
export const measureCortexMVectorTableBytes = (spec: {
  readonly scanBytes: Buffer;
  readonly baseAddress: bigint | null;
  readonly artifactSizeBytes: number;
  readonly hasCortexMHeader: boolean;
}): number => {
  if (!spec.hasCortexMHeader || spec.scanBytes.length < 8) return 0;
  const resetWord = readUint32At(spec.scanBytes, 4, true);
  if (resetWord === undefined || (resetWord & 1) === 0) return 0;
  const resetTarget = BigInt((resetWord & ~1) >>> 0);
  const base = spec.baseAddress ?? resetTarget & 0xfff0_0000n;
  const basePrefix = base & 0xfff0_0000n;
  const imageEnd = base + BigInt(spec.artifactSizeBytes);
  let maxEnd = Math.min(spec.scanBytes.length, MAX_CORTEX_M_VECTOR_TABLE_BYTES);
  if (resetTarget >= base + 8n && resetTarget < imageEnd) {
    maxEnd = Math.min(maxEnd, Number(resetTarget - base));
  }
  let vectorTableBytes = Math.min(8, maxEnd);
  for (let off = 8; off + 4 <= maxEnd; off += 4) {
    const w = readUint32At(spec.scanBytes, off, true);
    if (w === undefined) break;
    if (w === 0 || w === 0xffff_ffff) continue;
    if ((w & 1) === 0) break;
    const target = BigInt((w & ~1) >>> 0);
    if (target < 8n) break;
    const inImage = target >= base + BigInt(off + 4) && target < imageEnd;
    const sameSystemPrefix = off < 64 && (target & 0xfff0_0000n) === basePrefix;
    if (!inImage && !sameSystemPrefix) break;
    if (inImage) {
      maxEnd = Math.min(maxEnd, Number(target - base));
      if (off + 4 > maxEnd) break;
    }
    vectorTableBytes = off + 4;
  }
  return vectorTableBytes;
};

const allowsArch = (
  hint: FootprintArchitecture | null,
  target: FootprintArchitecture,
): boolean => hint === null || hint === target;

const probeCortexMHeader = (
  scanBytes: Buffer,
  architectureHint: FootprintArchitecture | null,
  baseAddressHint: bigint | null,
): FootprintArchitectureCandidate | null => {
  if (!allowsArch(architectureHint, "arm-thumb")) return null;
  const decoded = decodeArmMVectorSlots({
    tableBytes: scanBytes,
    vectorTableOffset: 0,
    vtorAddress: 0,
    architecture: "armv7-m",
    entryCount: 4,
    svdMap: EMPTY_SVD_IRQ_MAP,
    anomalies: [],
  });
  const spWord = decoded.initialStackPointerWord;
  const sramSp =
    decoded.initialStackPointerValid &&
    spWord !== null &&
    spWord >= 0x1000_0000 &&
    spWord <= 0x3fff_ffff;
  const resetEntry = decoded.entries[1];
  const resetCleared =
    resetEntry?.status === "active" && resetEntry.target_code_address !== null
      ? BigInt(resetEntry.target_code_address)
      : null;
  if (!sramSp || resetCleared === null || resetCleared < 0x8n) return null;

  const derivedBase = baseAddressHint ?? resetCleared & 0xfff0_0000n;
  const extraHandlers =
    decoded.entries[2]?.status === "active" &&
    decoded.entries[3]?.status === "active";
  const obs = [
    `Word 0 InitialSP=${formatFootprintHex(BigInt(spWord))} (4-byte aligned SRAM stack top)`,
    `Word 1 Reset=${formatFootprintHex(resetCleared)} (Thumb bit 0 set)`,
  ];
  if (extraHandlers) {
    obs.push(
      "Words 2..3 (NMI, HardFault) also hold odd Thumb handler addresses",
    );
  }
  return {
    architecture: "arm-thumb",
    endianness: "little",
    candidate_base_address: formatFootprintHex(derivedBase),
    initial_stack_pointer: formatFootprintHex(BigInt(spWord)),
    entry_address: formatFootprintHex(resetCleared),
    score: extraHandlers
      ? FOOTPRINT_CANDIDATE_SCORES.cortexMHeaderWithCoreHandlers
      : FOOTPRINT_CANDIDATE_SCORES.cortexMHeaderBasic,
    basis:
      architectureHint === "arm-thumb"
        ? "caller_hint"
        : "vector_header_and_instructions",
    supporting_observations: obs,
  };
};

const isA32VectorWord = (w: number): boolean =>
  w >>> 24 === 0xea ||
  (w & 0xff7f_f000) >>> 0 === 0xe51f_f000 ||
  (w & 0xfff0_f000) >>> 0 === 0xe3a0_f000;

const decodeA32ResetSlot0 = (scanBytes: Buffer, vtorAddress: number) =>
  decodeArmArVectorSlots({
    tableBytes: scanBytes,
    vectorTableOffset: 0,
    vtorAddress,
    entryCount: 1,
    anomalies: [],
  }).slots[0];

const resolveA32BaseAndEntry = (
  scanBytes: Buffer,
  baseAddressHint: bigint | null,
): {
  readonly candidateBase: string | null;
  readonly entryAddr: string | null;
} => {
  const probe0 = decodeA32ResetSlot0(scanBytes, 0);
  const isAbsEncoding =
    probe0?.encoding === "ldr_pc_literal" || probe0?.encoding === "mov_pc_imm";
  const absReset =
    isAbsEncoding && probe0.target_code_address !== null
      ? BigInt(probe0.target_code_address)
      : null;
  const baseBig =
    baseAddressHint ?? (absReset === null ? null : absReset & 0xfff0_0000n);
  if (baseBig === null) return { candidateBase: null, entryAddr: null };
  const targetHex =
    decodeA32ResetSlot0(scanBytes, Number(baseBig))?.target_code_address ??
    null;
  return {
    candidateBase: formatFootprintHex(baseBig),
    entryAddr:
      targetHex === null ? null : formatFootprintHex(BigInt(targetHex)),
  };
};

const probeArmA32Header = (
  scanBytes: Buffer,
  architectureHint: FootprintArchitecture | null,
  baseAddressHint: bigint | null,
): FootprintArchitectureCandidate | null => {
  if (
    !allowsArch(architectureHint, "arm-a32") ||
    (baseAddressHint !== null && baseAddressHint > 0xffff_ffffn)
  ) {
    return null;
  }
  const w0 = readUint32At(scanBytes, 0, true);
  const w1 = readUint32At(scanBytes, 4, true);
  const w2 = readUint32At(scanBytes, 8, true);
  if (!isA32VectorWord(w0) || (!isA32VectorWord(w1) && !isA32VectorWord(w2))) {
    return null;
  }
  const { candidateBase, entryAddr } = resolveA32BaseAndEntry(
    scanBytes,
    baseAddressHint,
  );
  return {
    architecture: "arm-a32",
    endianness: "little",
    candidate_base_address: candidateBase,
    initial_stack_pointer: null,
    entry_address: entryAddr,
    score: FOOTPRINT_CANDIDATE_SCORES.armA32VectorHeader,
    basis:
      architectureHint === "arm-a32"
        ? "caller_hint"
        : "vector_header_and_instructions",
    supporting_observations: [
      `Offset 0x00 holds A32 exception vector instruction (${formatFootprintHex(BigInt(w0))})`,
    ],
  };
};

const isEven24BitPtr = (w: number, minVal: number): boolean =>
  w >= minVal && w < 0x0100_0000 && (w & 1) === 0;

const hasCoherentM68kCoreVectors = (
  scanBytes: Buffer,
  w0Be: number,
  w1Be: number,
): boolean => {
  const w2Be = readUint32At(scanBytes, 8, false);
  const w3Be = readUint32At(scanBytes, 12, false);
  return (
    isEven24BitPtr(w0Be, 0x400) &&
    isEven24BitPtr(w1Be, 0x10) &&
    isEven24BitPtr(w2Be, 0x10) &&
    isEven24BitPtr(w3Be, 0x10) &&
    ((w2Be ^ w1Be) & 0xfff0_0000) === 0 &&
    ((w3Be ^ w1Be) & 0xfff0_0000) === 0
  );
};

const probeM68kHeader = (
  scanBytes: Buffer,
  architectureHint: FootprintArchitecture | null,
  baseAddressHint: bigint | null,
  hadCortexM: boolean,
): FootprintArchitectureCandidate | null => {
  if (hadCortexM || !allowsArch(architectureHint, "m68k")) return null;
  const w0Be = readUint32At(scanBytes, 0, false);
  const w1Be = readUint32At(scanBytes, 4, false);
  const valid =
    architectureHint === "m68k"
      ? isEven24BitPtr(w0Be, 2) && isEven24BitPtr(w1Be, 8)
      : hasCoherentM68kCoreVectors(scanBytes, w0Be, w1Be);
  if (!valid) return null;
  return {
    architecture: "m68k",
    endianness: "big",
    candidate_base_address: formatFootprintHex(
      baseAddressHint ?? BigInt(w1Be) & 0xfff0_0000n,
    ),
    initial_stack_pointer: formatFootprintHex(BigInt(w0Be)),
    entry_address: formatFootprintHex(BigInt(w1Be)),
    score: FOOTPRINT_CANDIDATE_SCORES.m68kVectorHeader,
    basis:
      architectureHint === "m68k"
        ? "caller_hint"
        : "vector_header_and_instructions",
    supporting_observations: [
      `Big-endian InitialSSP=${formatFootprintHex(BigInt(w0Be))}, ResetPC=${formatFootprintHex(BigInt(w1Be))}`,
    ],
  };
};

export const probeLeadingVectorHeaders = (spec: {
  readonly scanOffset: number;
  readonly scanBytes: Buffer;
  readonly architectureHint: FootprintArchitecture | null;
  readonly baseAddressHint: bigint | null;
}): FootprintArchitectureCandidate[] => {
  if (spec.scanOffset !== 0 || spec.scanBytes.length < 16) return [];
  const found: FootprintArchitectureCandidate[] = [];
  const cm = probeCortexMHeader(
    spec.scanBytes,
    spec.architectureHint,
    spec.baseAddressHint,
  );
  if (cm !== null) found.push(cm);
  const a32 = probeArmA32Header(
    spec.scanBytes,
    spec.architectureHint,
    spec.baseAddressHint,
  );
  if (a32 !== null) found.push(a32);
  const m68k = probeM68kHeader(
    spec.scanBytes,
    spec.architectureHint,
    spec.baseAddressHint,
    cm !== null,
  );
  if (m68k !== null) found.push(m68k);
  return found;
};
