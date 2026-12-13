import { readUint16At, readUint32At } from "../binaryContainer.js";
import type { FootprintArchitecture } from "./firmwareHardwareFootprint.js";
import {
  scanM68kAbsoluteLongSteps,
  type M68kVectorLayout,
  type NonRiscvScanResult,
} from "./firmwareHardwareFootprintM68k.js";
import {
  type PoolByteBitset,
  collectA32CandidatesSteps,
  collectThumbCandidatesSteps,
  collectXtensaCandidatesSteps,
} from "./firmwareLiteralPoolDecoders.js";
import { filterPoolSlotOverlapsSteps } from "./firmwareLiteralPoolOverlaps.js";
import {
  EMPTY_SVD_PERIPHERAL_PROFILE,
  createConstantClassifier,
} from "./firmwareLiteralPoolRegions.js";
import { isMmioRegionKind } from "./firmwareMmio.js";

const isThumbWideNonClobbering = (hw1: number, hw2: number): boolean => {
  if (hw1 === 0xf3af && (hw2 & 0xff00) === 0x8000) return true;
  const top12 = hw1 & 0xfff0;
  if (top12 === 0xf880 || top12 === 0xf8a0 || top12 === 0xf8c0) return true;
  return (hw1 & 0xff70) === 0xf840 && (hw2 & 0x0900) === 0x0800;
};

const applyThumbWideWord = (
  hw1: number,
  hw2: number,
  lowHalf: Map<number, number>,
  onAddress: (addr: bigint) => void,
): void => {
  const isMovw = (hw1 & 0xfbf0) === 0xf240 && (hw2 & 0x8000) === 0;
  const isMovt = (hw1 & 0xfbf0) === 0xf2c0 && (hw2 & 0x8000) === 0;
  const rd = (hw2 >>> 8) & 0xf;
  if (isMovw || isMovt) {
    if (rd >= 13) {
      lowHalf.clear();
      return;
    }
    const imm16 =
      ((hw1 & 0xf) << 12) |
      (((hw1 >>> 10) & 1) << 11) |
      (((hw2 >>> 12) & 7) << 8) |
      (hw2 & 0xff);
    if (isMovw) {
      lowHalf.set(rd, imm16);
      return;
    }
    const lo = lowHalf.get(rd);
    if (lo !== undefined) {
      onAddress(BigInt(((imm16 << 16) | lo) >>> 0));
      lowHalf.delete(rd);
    }
    return;
  }
  if (
    (hw1 & 0xfbef) === 0xf04f &&
    (hw2 & 0x8000) === 0 &&
    ((hw1 >>> 10) & 1) === 0 &&
    ((hw2 >>> 12) & 7) === 0
  ) {
    if (rd < 13) lowHalf.set(rd, hw2 & 0xff);
    else lowHalf.clear();
    return;
  }
  if (!isThumbWideNonClobbering(hw1, hw2)) lowHalf.clear();
};

const THUMB_NARROW_NO_GPR_WRITE = new Set([
  0x5000, 0x5200, 0x5400, 0x6000, 0x7000, 0x8000, 0x9000,
]);

const applyThumbNarrowWord = (
  hw1: number,
  lowHalf: Map<number, number>,
): void => {
  if (hw1 === 0xbf00 || hw1 === 0x46c0) return;
  const top5 = hw1 & 0xf800;
  if (top5 === 0x2000) {
    lowHalf.set((hw1 >>> 8) & 7, hw1 & 0xff);
    return;
  }
  if (
    top5 === 0x2800 ||
    THUMB_NARROW_NO_GPR_WRITE.has(hw1 & 0xfe00) ||
    THUMB_NARROW_NO_GPR_WRITE.has(top5)
  ) {
    return;
  }
  if (
    top5 === 0x3000 ||
    top5 === 0x3800 ||
    top5 === 0x4800 ||
    top5 === 0x9800 ||
    top5 === 0xa000 ||
    top5 === 0xa800
  ) {
    lowHalf.delete((hw1 >>> 8) & 7);
    return;
  }
  if (
    hw1 < 0x2000 ||
    (hw1 & 0xfc00) === 0x4000 ||
    (hw1 >= 0x5600 && hw1 < 0x6000) ||
    top5 === 0x6800 ||
    top5 === 0x7800 ||
    top5 === 0x8800
  ) {
    lowHalf.delete(hw1 & 7);
    return;
  }
  lowHalf.clear();
};

const scanThumbMovwMovtSteps = function* (
  scanBytes: Buffer,
  confirmedPools: PoolByteBitset,
  startOffset: number,
  shouldStop: () => boolean,
  onAddress: (addr: bigint) => void,
): Generator<"step", number, void> {
  const lowHalf = new Map<number, number>();
  let off = startOffset;
  let nextYield = off + 0x4000;
  while (off + 2 <= scanBytes.length && !shouldStop()) {
    if (off >= nextYield) {
      yield "step";
      nextYield = off + 0x4000;
    }
    if (confirmedPools.overlaps(off, 2)) {
      lowHalf.clear();
      off += 2;
      continue;
    }
    const hw1 = readUint16At(scanBytes, off, true) ?? 0;
    if (hw1 >= 0xe800) {
      if (off + 4 > scanBytes.length) break;
      if (confirmedPools.overlaps(off, 4)) {
        lowHalf.clear();
        off += 2;
        continue;
      }
      applyThumbWideWord(
        hw1,
        readUint16At(scanBytes, off + 2, true) ?? 0,
        lowHalf,
        onAddress,
      );
      off += 4;
      continue;
    }
    applyThumbNarrowWord(hw1, lowHalf);
    off += 2;
  }
  return off;
};

const applyA32Word = (
  word: number,
  lowHalf: Map<number, number>,
  onAddress: (addr: bigint) => void,
): void => {
  if (((word >>> 28) & 0xf) !== 0xe) {
    lowHalf.clear();
    return;
  }
  if (word === 0xe320_f000 || word === 0xe1a0_0000) return;
  const op = word & 0x0ff0_0000;
  const rd = (word >>> 12) & 0xf;
  if (op === 0x0300_0000 || op === 0x0340_0000) {
    if (rd >= 13) {
      lowHalf.clear();
      return;
    }
    const imm16 = (((word >>> 16) & 0xf) << 12) | (word & 0xfff);
    if (op === 0x0300_0000) {
      lowHalf.set(rd, imm16);
      return;
    }
    const lo = lowHalf.get(rd);
    if (lo !== undefined) {
      onAddress(BigInt(((imm16 << 16) | lo) >>> 0));
      lowHalf.delete(rd);
    }
    return;
  }
  if ((word & 0x0fef_0000) === 0x03a0_0000) {
    if (rd >= 13) {
      lowHalf.clear();
      return;
    }
    const rot = ((word >>> 8) & 0xf) * 2;
    const imm8 = word & 0xff;
    const val =
      rot === 0 ? imm8 : ((imm8 >>> rot) | (imm8 << (32 - rot))) >>> 0;
    if (val <= 0xffff) lowHalf.set(rd, val);
    else lowHalf.delete(rd);
    return;
  }
  if ((word & 0x0f30_0000) === 0x0500_0000) return;
  lowHalf.clear();
};

const scanA32MovwMovtSteps = function* (
  scanBytes: Buffer,
  confirmedPools: PoolByteBitset,
  shouldStop: () => boolean,
  onAddress: (addr: bigint) => void,
): Generator<"step", number, void> {
  const lowHalf = new Map<number, number>();
  let off = 0;
  for (; off + 4 <= scanBytes.length && !shouldStop(); off += 4) {
    if (off > 0 && (off & 0x3fff) === 0) yield "step";
    if (confirmedPools.overlaps(off, 4)) {
      lowHalf.clear();
      continue;
    }
    applyA32Word(readUint32At(scanBytes, off, true) ?? 0, lowHalf, onAddress);
  }
  return off;
};

export function* collectIsaPoolAddressesSteps(options: {
  readonly isa: "arm-thumb" | "arm-a32" | "xtensa";
  readonly scanBytes: Buffer;
  readonly baseAddress32: number;
  readonly imageBaseAddress32?: number;
  readonly artifactSizeBytes?: number;
  readonly thumbCodeStartOffset?: number;
  readonly shouldStop: () => boolean;
  readonly onAddress: (addr: bigint, mmioProbeSupported: boolean) => void;
}): Generator<
  "step",
  { readonly consumed: number | null; readonly outOfImageTargets: number },
  void
> {
  const { isa, scanBytes, baseAddress32, shouldStop, onAddress } = options;
  const thumbStart =
    isa === "arm-thumb"
      ? Math.min((options.thumbCodeStartOffset ?? 0) & ~1, scanBytes.length)
      : 0;
  const classifyDestination = createConstantClassifier({
    isa,
    baseAddress: options.imageBaseAddress32 ?? baseAddress32,
    fileBytes: options.artifactSizeBytes ?? scanBytes.length,
    svdProfile: EMPTY_SVD_PERIPHERAL_PROFILE,
  });
  const raw =
    isa === "arm-thumb"
      ? yield* collectThumbCandidatesSteps(
          scanBytes,
          baseAddress32,
          thumbStart,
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
  const { confirmedPoolBytes } = yield* filterPoolSlotOverlapsSteps(
    raw.candidates,
    scanBytes.length,
  );
  for (let i = 0; i < raw.candidates.length && !shouldStop(); i += 1) {
    if (i > 0 && (i & 0x3fff) === 0) yield "step";
    const insnOff = raw.candidates.insnOffsetAt(i);
    const insnSize = raw.candidates.insnSizeAt(i);
    if (confirmedPoolBytes.overlaps(insnOff, insnSize)) continue;
    const loaded = readUint32At(
      scanBytes,
      raw.candidates.poolOffsetAt(i),
      true,
    );
    if (loaded !== undefined) {
      const u32 = loaded >>> 0;
      const destClassified = classifyDestination(u32);
      onAddress(BigInt(u32), isMmioRegionKind(destClassified.regionKind));
    }
  }
  if (isa === "arm-thumb" && !shouldStop()) {
    const consumed = yield* scanThumbMovwMovtSteps(
      scanBytes,
      confirmedPoolBytes,
      thumbStart,
      shouldStop,
      (addr) => onAddress(addr, false),
    );
    return { consumed, outOfImageTargets: raw.outOfImageTargets };
  }
  if (isa === "arm-a32" && !shouldStop()) {
    const consumed = yield* scanA32MovwMovtSteps(
      scanBytes,
      confirmedPoolBytes,
      shouldStop,
      (addr) => onAddress(addr, false),
    );
    return { consumed, outOfImageTargets: raw.outOfImageTargets };
  }
  return { consumed: null, outOfImageTargets: raw.outOfImageTargets };
}

const zeroGapResult = (
  bytes: number,
  outOfImagePoolTargets = 0,
): NonRiscvScanResult => ({
  examinedBytes: bytes,
  endOffset: bytes,
  unexaminedGap: null,
  outOfImagePoolTargets,
});

export const isLiteralPoolFootprintArch = (
  arch: FootprintArchitecture | null,
): arch is "arm-thumb" | "arm-a32" | "xtensa" =>
  arch === "arm-thumb" || arch === "arm-a32" || arch === "xtensa";

export function* collectNonRiscvFootprintAddressesSteps(options: {
  readonly arch: FootprintArchitecture | null;
  readonly scanBytes: Buffer;
  readonly baseAddress32: number;
  readonly imageBaseAddress32?: number;
  readonly artifactSizeBytes?: number;
  readonly cortexMVectorTableBytes?: number;
  readonly m68kLayout: M68kVectorLayout;
  readonly shouldStop: () => boolean;
  readonly onAddress: (addr: bigint, mmioProbeSupported: boolean) => void;
}): Generator<"step", NonRiscvScanResult | null, void> {
  const {
    arch,
    scanBytes,
    baseAddress32,
    imageBaseAddress32,
    artifactSizeBytes,
    cortexMVectorTableBytes,
    m68kLayout,
    shouldStop,
    onAddress,
  } = options;
  if (isLiteralPoolFootprintArch(arch)) {
    const pool = yield* collectIsaPoolAddressesSteps({
      isa: arch,
      scanBytes,
      baseAddress32,
      ...(imageBaseAddress32 === undefined ? {} : { imageBaseAddress32 }),
      ...(artifactSizeBytes === undefined ? {} : { artifactSizeBytes }),
      ...(cortexMVectorTableBytes === undefined
        ? {}
        : { thumbCodeStartOffset: cortexMVectorTableBytes }),
      shouldStop,
      onAddress,
    });
    return zeroGapResult(pool.consumed ?? 0, pool.outOfImageTargets);
  }
  if (arch === "m68k") {
    return yield* scanM68kAbsoluteLongSteps({
      scanBytes,
      layout: m68kLayout,
      shouldStop,
      onAddress: (addr) => onAddress(addr, false),
    });
  }
  if (arch === null) {
    const thumbPool = yield* collectIsaPoolAddressesSteps({
      isa: "arm-thumb",
      scanBytes,
      baseAddress32,
      ...(imageBaseAddress32 === undefined ? {} : { imageBaseAddress32 }),
      ...(artifactSizeBytes === undefined ? {} : { artifactSizeBytes }),
      shouldStop,
      onAddress,
    });
    const a32Pool = !shouldStop()
      ? yield* collectIsaPoolAddressesSteps({
          isa: "arm-a32",
          scanBytes,
          baseAddress32,
          ...(imageBaseAddress32 === undefined ? {} : { imageBaseAddress32 }),
          ...(artifactSizeBytes === undefined ? {} : { artifactSizeBytes }),
          shouldStop,
          onAddress,
        })
      : { consumed: 0, outOfImageTargets: 0 };
    return zeroGapResult(
      Math.max(thumbPool.consumed ?? 0, a32Pool.consumed ?? 0),
      thumbPool.outOfImageTargets + a32Pool.outOfImageTargets,
    );
  }
  return null;
}

export const collectScanOmissions = (spec: {
  readonly scanOffset: number;
  readonly artifactSizeBytes: number;
  readonly availableFromOffset: number;
  readonly examinedBytes: number;
  readonly scanEndRel: number;
  readonly unexaminedGap: {
    readonly start: number;
    readonly end: number;
  } | null;
  readonly truncatedByScanBudget: boolean;
  readonly outOfImagePoolTargets: number;
}): { readonly omissions: string[]; readonly extraLimitations: string[] } => {
  const omissions: string[] = [];
  const extraLimitations: string[] = [];
  if (spec.unexaminedGap !== null) {
    const gapBytes = spec.unexaminedGap.end - spec.unexaminedGap.start;
    if (gapBytes > 0) {
      omissions.push(
        `Skipped ${String(gapBytes)} unexamined byte(s) at offset ${String(spec.scanOffset + spec.unexaminedGap.start)}..${String(spec.scanOffset + spec.unexaminedGap.end)} between the decoded vector table and handler entry.`,
      );
    }
  }
  if (spec.scanEndRel < spec.availableFromOffset) {
    omissions.push(
      spec.truncatedByScanBudget
        ? `Scanned ${String(spec.examinedBytes)} of ${String(spec.availableFromOffset)} available byte(s) from offset ${String(spec.scanOffset)} due to max_scan_bytes.`
        : `Skipped ${String(spec.availableFromOffset - spec.scanEndRel)} trailing byte(s) at offset ${String(spec.scanOffset + spec.scanEndRel)} that did not form a complete instruction.`,
    );
  }
  if (spec.outOfImagePoolTargets > 0) {
    const sliceEnd = spec.scanOffset + spec.scanEndRel;
    if (spec.scanOffset > 0 || sliceEnd < spec.artifactSizeBytes) {
      omissions.push(
        `Skipped ${String(spec.outOfImagePoolTargets)} PC-relative literal-pool load target(s) outside scan_range ${String(spec.scanOffset)}..${String(sliceEnd)}; literal values elsewhere in the ${String(spec.artifactSizeBytes)}-byte image were not resolved.`,
      );
    } else {
      extraLimitations.push(
        `Observed ${String(spec.outOfImagePoolTargets)} PC-relative literal-pool load target(s) outside the ${String(spec.artifactSizeBytes)}-byte image; their loaded values could not be resolved from the file.`,
      );
    }
  }
  return { omissions, extraLimitations };
};
