import { readUint16At, readUint32At } from "../binaryContainer.js";
import type { FootprintArchitecture } from "./firmwareHardwareFootprint.js";
import {
  type CompactCandidateBuffer,
  PoolByteBitset,
  collectA32CandidatesSteps,
  collectThumbCandidatesSteps,
  collectXtensaCandidatesSteps,
} from "./firmwareLiteralPoolDecoders.js";

const buildConfirmedPoolLoads = function* (
  candidates: CompactCandidateBuffer,
  byteLength: number,
): Generator<"step", PoolByteBitset, void> {
  const allTargets = new PoolByteBitset(byteLength);
  for (let i = 0; i < candidates.length; i += 1) {
    if (i > 0 && (i & 0x3fff) === 0) yield "step";
    allTargets.markWord(candidates.poolOffsetAt(i));
  }
  const confirmed = new PoolByteBitset(byteLength);
  for (let i = 0; i < candidates.length; i += 1) {
    if (i > 0 && (i & 0x3fff) === 0) yield "step";
    if (
      !allTargets.overlaps(candidates.insnOffsetAt(i), candidates.insnSizeAt(i))
    ) {
      confirmed.markWord(candidates.poolOffsetAt(i));
    }
  }
  return confirmed;
};

const applyThumbWideWord = (
  hw1: number,
  hw2: number,
  lowHalf: Map<number, number>,
  onAddress: (addr: bigint) => void,
): void => {
  const isMovw = (hw1 & 0xfbf0) === 0xf240 && (hw2 & 0x8000) === 0;
  const isMovt = (hw1 & 0xfbf0) === 0xf2c0 && (hw2 & 0x8000) === 0;
  if (!isMovw && !isMovt) {
    if ((hw1 & 0xf800) === 0xf000 && (hw2 & 0x8000) !== 0) lowHalf.clear();
    return;
  }
  const rd = (hw2 >>> 8) & 0xf;
  const imm16 =
    ((hw1 & 0xf) << 12) |
    (((hw1 >>> 10) & 1) << 11) |
    (((hw2 >>> 12) & 7) << 8) |
    (hw2 & 0xff);
  if (isMovw) {
    if (rd < 13) lowHalf.set(rd, imm16);
    return;
  }
  const lo = lowHalf.get(rd);
  if (lo !== undefined) {
    onAddress(BigInt(((imm16 << 16) | lo) >>> 0));
    lowHalf.delete(rd);
  }
};

const scanThumbMovwMovtSteps = function* (
  scanBytes: Buffer,
  confirmedPools: PoolByteBitset,
  shouldStop: () => boolean,
  onAddress: (addr: bigint) => void,
): Generator<"step", void, void> {
  const lowHalf = new Map<number, number>();
  let off = 0;
  let nextYield = 0x4000;
  while (off + 2 <= scanBytes.length && !shouldStop()) {
    if (off >= nextYield) {
      yield "step";
      nextYield = off + 0x4000;
    }
    if (confirmedPools.overlaps(off, 2)) {
      off += 2;
      continue;
    }
    const hw1 = readUint16At(scanBytes, off, true) ?? 0;
    if (hw1 >= 0xe800) {
      if (off + 4 > scanBytes.length) break;
      if (confirmedPools.overlaps(off, 4)) {
        off += 2;
        continue;
      }
      const hw2 = readUint16At(scanBytes, off + 2, true) ?? 0;
      applyThumbWideWord(hw1, hw2, lowHalf, onAddress);
      off += 4;
      continue;
    }
    if (
      (hw1 & 0xf000) === 0xd000 ||
      (hw1 & 0xf800) === 0xe000 ||
      hw1 === 0x4770
    ) {
      lowHalf.clear();
    } else if ((hw1 & 0xf800) === 0x2000 || (hw1 & 0xf800) === 0x4800) {
      lowHalf.delete((hw1 >>> 8) & 7);
    }
    off += 2;
  }
};

const scanA32MovwMovtSteps = function* (
  scanBytes: Buffer,
  confirmedPools: PoolByteBitset,
  shouldStop: () => boolean,
  onAddress: (addr: bigint) => void,
): Generator<"step", void, void> {
  const lowHalf = new Map<number, number>();
  for (let off = 0; off + 4 <= scanBytes.length && !shouldStop(); off += 4) {
    if (off > 0 && (off & 0x3fff) === 0) yield "step";
    if (confirmedPools.overlaps(off, 4)) continue;
    const word = readUint32At(scanBytes, off, true) ?? 0;
    const cond = (word >>> 28) & 0xf;
    if (cond === 0xf) continue;
    const op = word & 0x0ff0_0000;
    if (op === 0x0300_0000 || op === 0x0340_0000) {
      const rd = (word >>> 12) & 0xf;
      const imm16 = (((word >>> 16) & 0xf) << 12) | (word & 0xfff);
      if (op === 0x0300_0000) {
        if (rd < 13) lowHalf.set(rd, imm16);
      } else {
        const lo = lowHalf.get(rd);
        if (lo !== undefined) {
          onAddress(BigInt(((imm16 << 16) | lo) >>> 0));
          lowHalf.delete(rd);
        }
      }
    } else if ((word & 0x0e00_0000) === 0x0a00_0000) {
      lowHalf.clear();
    }
  }
};

export function* collectIsaPoolAddressesSteps(options: {
  readonly isa: "arm-thumb" | "arm-a32" | "xtensa";
  readonly scanBytes: Buffer;
  readonly baseAddress32: number;
  readonly shouldStop: () => boolean;
  readonly onAddress: (addr: bigint) => void;
}): Generator<"step", void, void> {
  const { isa, scanBytes, baseAddress32, shouldStop, onAddress } = options;
  const raw =
    isa === "arm-thumb"
      ? yield* collectThumbCandidatesSteps(
          scanBytes,
          baseAddress32,
          0,
          scanBytes.length,
        )
      : isa === "arm-a32"
        ? yield* collectA32CandidatesSteps(
            scanBytes,
            baseAddress32,
            0,
            scanBytes.length,
          )
        : yield* collectXtensaCandidatesSteps(
            scanBytes,
            baseAddress32,
            0,
            scanBytes.length,
          );
  const confirmedPools = yield* buildConfirmedPoolLoads(
    raw.candidates,
    scanBytes.length,
  );
  for (let i = 0; i < raw.candidates.length && !shouldStop(); i += 1) {
    if (i > 0 && (i & 0x3fff) === 0) yield "step";
    const insnOff = raw.candidates.insnOffsetAt(i);
    const insnSize = raw.candidates.insnSizeAt(i);
    if (confirmedPools.overlaps(insnOff, insnSize)) continue;
    const loaded = readUint32At(
      scanBytes,
      raw.candidates.poolOffsetAt(i),
      true,
    );
    if (loaded !== undefined) onAddress(BigInt(loaded >>> 0));
  }
  if (isa === "arm-thumb" && !shouldStop()) {
    yield* scanThumbMovwMovtSteps(
      scanBytes,
      confirmedPools,
      shouldStop,
      onAddress,
    );
  } else if (isa === "arm-a32" && !shouldStop()) {
    yield* scanA32MovwMovtSteps(
      scanBytes,
      confirmedPools,
      shouldStop,
      onAddress,
    );
  }
}

const m68kSourceExtensionBytes = (
  ea: number,
  sizeCode: "byte" | "word" | "long",
): number | null => {
  const mode = (ea >>> 3) & 7;
  const reg = ea & 7;
  if (mode <= 4) return 0;
  if (mode === 5 || mode === 6) return 2;
  if (reg === 0 || reg === 2 || reg === 3) return 2;
  if (reg === 1) return 4;
  if (reg === 4) return sizeCode === "long" ? 4 : 2;
  return null;
};

const stepM68kMoveAbsLong = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number | null => {
  const top = (opword >>> 12) & 0xf;
  if (top !== 1 && top !== 2 && top !== 3) return null;
  const sizeCode = top === 2 ? "long" : top === 3 ? "word" : "byte";
  const srcEa = opword & 0x3f;
  const dstMode = (opword >>> 6) & 7;
  const dstReg = (opword >>> 9) & 7;
  const dstIsAbsLong = dstMode === 7 && dstReg === 1;
  const srcExt = m68kSourceExtensionBytes(srcEa, sizeCode);
  if (srcExt === null) return null;
  let cursor = off + 2;
  if (srcEa === 0x39) {
    if (cursor + 4 > scanBytes.length) return scanBytes.length;
    onAddress(BigInt(readUint32At(scanBytes, cursor, false) >>> 0));
  }
  cursor += srcExt;
  if (dstIsAbsLong) {
    if (cursor + 4 > scanBytes.length) return scanBytes.length;
    onAddress(BigInt(readUint32At(scanBytes, cursor, false) >>> 0));
    cursor += 4;
  } else if (
    dstMode === 5 ||
    dstMode === 6 ||
    (dstMode === 7 && dstReg === 0)
  ) {
    cursor += 2;
  }
  return srcEa === 0x39 || dstIsAbsLong ? cursor : null;
};

const M68K_BIT_ABS_LONG_OPWORDS = new Set([0x0839, 0x0879, 0x08b9, 0x08f9]);
const M68K_IMM_OP_HIGH_BYTES = new Set([
  0x0000, 0x0200, 0x0400, 0x0600, 0x0a00, 0x0c00,
]);
const M68K_SINGLE_EA_GROUPS = new Set([4, 8, 9, 0xb, 0xc, 0xd]);

const stepM68kGroup0AbsLong = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number | null => {
  if (M68K_BIT_ABS_LONG_OPWORDS.has(opword)) {
    if (off + 8 > scanBytes.length) return scanBytes.length;
    onAddress(BigInt(readUint32At(scanBytes, off + 4, false) >>> 0));
    return off + 8;
  }
  if (!M68K_IMM_OP_HIGH_BYTES.has(opword & 0xff00)) return null;
  const sz = (opword >>> 6) & 3;
  if (sz > 2) return null;
  const immBytes = sz === 2 ? 4 : 2;
  if (off + 2 + immBytes + 4 > scanBytes.length) return scanBytes.length;
  onAddress(BigInt(readUint32At(scanBytes, off + 2 + immBytes, false) >>> 0));
  return off + 6 + immBytes;
};

const stepM68kSingleEaAbsLong = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number | null => {
  if ((opword & 0x3f) !== 0x39) return null;
  const top = (opword >>> 12) & 0xf;
  if (top === 0)
    return stepM68kGroup0AbsLong(scanBytes, off, opword, onAddress);
  if (!M68K_SINGLE_EA_GROUPS.has(top)) return null;
  if (off + 6 > scanBytes.length) return scanBytes.length;
  onAddress(BigInt(readUint32At(scanBytes, off + 2, false) >>> 0));
  return off + 6;
};

export function* scanM68kAbsoluteLongSteps(options: {
  readonly scanBytes: Buffer;
  readonly startOffset: number;
  readonly shouldStop: () => boolean;
  readonly onAddress: (addr: bigint) => void;
}): Generator<"step", void, void> {
  const { scanBytes, shouldStop, onAddress } = options;
  let off = options.startOffset & ~1;
  let nextYield = off + 0x4000;
  while (off + 2 <= scanBytes.length && !shouldStop()) {
    if (off >= nextYield) {
      yield "step";
      nextYield = off + 0x4000;
    }
    const opword = readUint16At(scanBytes, off, false) ?? 0;
    const moveNext = stepM68kMoveAbsLong(scanBytes, off, opword, onAddress);
    if (moveNext !== null) {
      off = moveNext;
      continue;
    }
    const singleNext = stepM68kSingleEaAbsLong(
      scanBytes,
      off,
      opword,
      onAddress,
    );
    if (singleNext !== null) {
      off = singleNext;
      continue;
    }
    off += 2;
  }
}

export const resolveM68kCodeStartOffset = (
  entryHex: string | null,
  baseHex: string | null,
  hasVectorTable: boolean,
  scanLength: number,
): number => {
  if (entryHex !== null && baseHex !== null) {
    const rel = BigInt(entryHex) - BigInt(baseHex);
    if (rel >= 0n && rel + 2n <= BigInt(scanLength) && (rel & 1n) === 0n) {
      return Number(rel);
    }
  }
  return hasVectorTable && scanLength >= 16 ? 16 : 0;
};

export const isLiteralPoolFootprintArch = (
  arch: FootprintArchitecture | null,
): arch is "arm-thumb" | "arm-a32" | "xtensa" =>
  arch === "arm-thumb" || arch === "arm-a32" || arch === "xtensa";

export function* collectNonRiscvFootprintAddressesSteps(options: {
  readonly arch: FootprintArchitecture | null;
  readonly scanBytes: Buffer;
  readonly baseAddress32: number;
  readonly m68kStartOffset: number;
  readonly shouldStop: () => boolean;
  readonly onAddress: (addr: bigint) => void;
}): Generator<"step", void, void> {
  const {
    arch,
    scanBytes,
    baseAddress32,
    m68kStartOffset,
    shouldStop,
    onAddress,
  } = options;
  if (isLiteralPoolFootprintArch(arch)) {
    yield* collectIsaPoolAddressesSteps({
      isa: arch,
      scanBytes,
      baseAddress32,
      shouldStop,
      onAddress,
    });
    return;
  }
  if (arch === "m68k") {
    yield* scanM68kAbsoluteLongSteps({
      scanBytes,
      startOffset: m68kStartOffset,
      shouldStop,
      onAddress,
    });
    return;
  }
  if (arch === null) {
    yield* collectIsaPoolAddressesSteps({
      isa: "arm-thumb",
      scanBytes,
      baseAddress32,
      shouldStop,
      onAddress,
    });
    if (!shouldStop()) {
      yield* collectIsaPoolAddressesSteps({
        isa: "arm-a32",
        scanBytes,
        baseAddress32,
        shouldStop,
        onAddress,
      });
    }
  }
}
