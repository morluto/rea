import { BinaryReader, readUint16At } from "../binaryContainer.js";
import {
  formatFootprintHex,
  type FootprintArchitecture,
  type FootprintArchitectureCandidate,
} from "./firmwareHardwareFootprint.js";
import {
  inspectRiscvCompressed,
  inspectRiscvWord,
  type RiscvFootprintState,
  type SubsystemFlags,
} from "./firmwareHardwareFootprintRiscv.js";
import { FIRMWARE_MMIO_BUDGETS } from "./firmwareMmio.js";
import { disassembleSplitImmediateStream } from "./firmwareMmioSynthesisDecoders.js";

const isPrintableAsciiByte = (b: number): boolean => b >= 0x20 && b <= 0x7e;

const isPrintableAsciiWord = (w: number): boolean =>
  isPrintableAsciiByte(w & 0xff) &&
  isPrintableAsciiByte((w >>> 8) & 0xff) &&
  isPrintableAsciiByte((w >>> 16) & 0xff) &&
  isPrintableAsciiByte((w >>> 24) & 0xff);

const isRv64ShiftOrAddSubFunct = (funct3: number, funct7: number): boolean =>
  (funct3 === 1 && funct7 === 0x00) ||
  (funct3 === 5 && (funct7 === 0x00 || funct7 === 0x20));

const isRv64Op32Word = (
  word: number,
  funct3: number,
  funct7: number,
): boolean => {
  if (funct7 === 0x01) return funct3 === 0 || funct3 >= 4;
  if (funct7 === 0x20 && isPrintableAsciiWord(word)) return false;
  if (funct3 === 0) return funct7 === 0x00 || funct7 === 0x20;
  return isRv64ShiftOrAddSubFunct(funct3, funct7);
};

const isRv64ExclusiveWord = (
  state: RiscvFootprintState,
  word: number,
): boolean => {
  const opcode = word & 0x7f;
  const rd = (word >>> 7) & 0x1f;
  const funct3 = (word >>> 12) & 0x7;
  const funct7 = word >>> 25;
  if (opcode === 0x1b) {
    return funct3 === 0 || isRv64ShiftOrAddSubFunct(funct3, funct7);
  }
  if (opcode === 0x3b) return rd !== 0 && isRv64Op32Word(word, funct3, funct7);
  if (opcode === 0x03) return rd !== 0 && (funct3 === 3 || funct3 === 6);
  if (opcode === 0x23 && funct3 === 3) {
    const rs1 = (word >>> 15) & 0x1f;
    return rs1 === 2 || state.rvLuiRegs.has(rs1);
  }
  return false;
};

export const emptySubsystemFlags = (): SubsystemFlags => ({
  vectorTable: false,
  timersOrIrqs: false,
  mpuOrPmp: false,
  watchdog: false,
  fpuSetup: false,
});

export const mergeSubsystemFlags = (
  target: SubsystemFlags,
  source: SubsystemFlags,
): void => {
  if (source.vectorTable) target.vectorTable = true;
  if (source.timersOrIrqs) target.timersOrIrqs = true;
  if (source.mpuOrPmp) target.mpuOrPmp = true;
  if (source.watchdog) target.watchdog = true;
  if (source.fpuSetup) target.fpuSetup = true;
};

export function* walkRiscvInstructionStream(
  scanBytes: Buffer,
  state: RiscvFootprintState,
): Generator<"step", number, void> {
  const reader = new BinaryReader(
    scanBytes,
    true,
    "firmware-hardware-footprint",
  );
  let nextYield = 0x4000;
  let pcOff = 0;
  for (; pcOff + 2 <= scanBytes.length;) {
    if (state.shouldStop?.() === true) break;
    if (pcOff >= nextYield) {
      yield "step";
      nextYield = pcOff + 0x4000;
    }
    const hw = reader.u16(pcOff);
    if ((hw & 0x3) !== 0x3) {
      inspectRiscvCompressed(state, hw);
      pcOff += 2;
    } else {
      if (pcOff + 4 > scanBytes.length) break;
      const word = reader.u32(pcOff);
      if (state.isRv64 && isRv64ExclusiveWord(state, word)) {
        state.widthSpecificSignals = (state.widthSpecificSignals ?? 0) + 1;
      }
      inspectRiscvWord(state, word);
      pcOff += 4;
    }
  }
  return pcOff;
}

const isRiscvMmioSynthAddress = (
  addr: bigint,
  imageStart: bigint,
  imageEnd: bigint,
): boolean => {
  if (addr >= imageStart && addr < imageEnd) return false;
  return (
    (addr >= 0x0200_0000n && addr < 0x0300_0000n) ||
    (addr >= 0x0c00_0000n && addr < 0x1800_0000n) ||
    (addr >= 0x4000_0000n && addr < 0x4008_0000n) ||
    (addr >= 0x5000_0000n && addr < 0x5008_0000n) ||
    (addr >= 0x6000_0000n && addr < 0x6010_0000n) ||
    (addr >= 0xe000_0000n && addr < 0xe010_0000n)
  );
};

const countRiscvInstructionsInSpan = (
  scanBytes: Buffer,
  highRel: number,
  lowRel: number,
): number => {
  let insns = 0;
  for (let pos = highRel; pos < lowRel;) {
    pos += (readUint16At(scanBytes, pos, true) & 0x3) === 0x3 ? 4 : 2;
    insns += 1;
  }
  return insns;
};

export const probeRiscvMmioFollowupWindow = (options: {
  readonly isRv64: boolean;
  readonly scanBytes: Buffer;
  readonly scanOffset: number;
  readonly baseAddress: bigint;
  readonly artifactSizeBytes: number;
}): {
  readonly compatible: boolean;
  readonly maxWindowInstructions: number;
} => {
  const maxSpace = options.isRv64 ? 0x1_0000_0000_0000_0000n : 0x1_0000_0000n;
  if (
    options.scanBytes.length < 2 ||
    options.baseAddress + BigInt(options.scanOffset) + 2n > maxSpace
  ) {
    return { compatible: false, maxWindowInstructions: 0 };
  }
  const maxWin = FIRMWARE_MMIO_BUDGETS.max_window_instructions.maximum;
  const defaultWin =
    FIRMWARE_MMIO_BUDGETS.max_window_instructions.default_value;
  const imageStart = options.baseAddress;
  const imageEnd = options.baseAddress + BigInt(options.artifactSizeBytes);
  let compatible = false;
  let maxWindowInstructions = 0;
  disassembleSplitImmediateStream({
    architecture: options.isRv64 ? "riscv64" : "riscv32",
    bytes: options.scanBytes,
    scanOffset: options.scanOffset,
    scanStartAddress: options.baseAddress + BigInt(options.scanOffset),
    maxWindowInstructions: maxWin,
    onCandidate: (cand) => {
      if (
        !isRiscvMmioSynthAddress(cand.synthesizedAddress, imageStart, imageEnd)
      ) {
        return;
      }
      compatible = true;
      const highRel = cand.highFileOffset - options.scanOffset;
      const lowRel = cand.lowFileOffset - options.scanOffset;
      if (lowRel - highRel <= defaultWin * 2) return;
      const win = countRiscvInstructionsInSpan(
        options.scanBytes,
        highRel,
        lowRel,
      );
      if (win > maxWindowInstructions) maxWindowInstructions = win;
    },
  });
  return { compatible, maxWindowInstructions };
};

export function* collectRiscvFootprintAperturesSteps(options: {
  readonly scanBytes: Buffer;
  readonly scanOffset: number;
  readonly artifactSizeBytes: number;
  readonly candidateBaseAddress: bigint | null;
  readonly isRv64: boolean;
  readonly shouldStop: () => boolean;
  readonly onRecord: (addr: bigint, rvArch: FootprintArchitecture) => void;
}): Generator<
  "step",
  {
    readonly consumedBytes: number;
    readonly mmioProbeCompatible: boolean;
    readonly maxMmioWindowInstructions: number;
  },
  void
> {
  const rvArch: FootprintArchitecture = options.isRv64 ? "riscv64" : "riscv32";
  const consumedBytes = yield* walkRiscvInstructionStream(options.scanBytes, {
    isRv64: options.isRv64,
    rvLuiRegs: new Map(),
    rvUpperRegs: new Set(),
    riscvSignals: 0,
    riscvDerivedBase: null,
    riscvMtvecAddress: null,
    riscvEntrySp: null,
    flags: emptySubsystemFlags(),
    shouldStop: options.shouldStop,
    onMmioAddress: (addr) => options.onRecord(addr, rvArch),
  });
  if (options.shouldStop() || options.candidateBaseAddress === null) {
    return {
      consumedBytes,
      mmioProbeCompatible: false,
      maxMmioWindowInstructions: 0,
    };
  }
  yield "step";
  const follow = probeRiscvMmioFollowupWindow({
    isRv64: options.isRv64,
    scanBytes: options.scanBytes,
    scanOffset: options.scanOffset,
    baseAddress: options.candidateBaseAddress,
    artifactSizeBytes: options.artifactSizeBytes,
  });
  return {
    consumedBytes,
    mmioProbeCompatible: follow.compatible,
    maxMmioWindowInstructions: follow.maxWindowInstructions,
  };
}

export interface RiscvStreamSummary {
  readonly riscvSignals: number;
  readonly widthSpecificSignals: number;
  readonly consumedBytes: number;
  readonly mmioSeen: boolean;
  readonly derivedBase: bigint | null;
  readonly mtvecAddress: bigint | null;
  readonly entrySp: bigint | null;
  readonly flags: SubsystemFlags;
}

export interface RiscvDiscoveryBundle {
  readonly rv32: RiscvStreamSummary | null;
  readonly rv64: RiscvStreamSummary | null;
}

const runSingleRiscvDiscoverySteps = function* (
  scanBytes: Buffer,
  isRv64: boolean,
): Generator<"step", RiscvStreamSummary, void> {
  let mmioSeen = false;
  const flags = emptySubsystemFlags();
  const state: RiscvFootprintState = {
    isRv64,
    rvLuiRegs: new Map(),
    rvUpperRegs: new Set(),
    seenCsrs: new Set(),
    riscvSignals: 0,
    widthSpecificSignals: 0,
    riscvDerivedBase: null,
    riscvMtvecAddress: null,
    riscvEntrySp: null,
    flags,
    shouldStop: () => false,
    onMmioAddress: () => {
      mmioSeen = true;
    },
  };
  const consumedBytes = yield* walkRiscvInstructionStream(scanBytes, state);
  return {
    riscvSignals: state.riscvSignals,
    widthSpecificSignals: state.widthSpecificSignals ?? 0,
    consumedBytes,
    mmioSeen,
    derivedBase: state.riscvDerivedBase,
    mtvecAddress: state.riscvMtvecAddress,
    entrySp: state.riscvEntrySp,
    flags,
  };
};

export function* discoverRiscvStreamsSteps(
  scanBytes: Buffer,
  architectureHint: FootprintArchitecture | null,
): Generator<"step", RiscvDiscoveryBundle, void> {
  if (architectureHint === "riscv32") {
    return {
      rv32: yield* runSingleRiscvDiscoverySteps(scanBytes, false),
      rv64: null,
    };
  }
  if (architectureHint === "riscv64") {
    return {
      rv32: null,
      rv64: yield* runSingleRiscvDiscoverySteps(scanBytes, true),
    };
  }
  if (architectureHint !== null) {
    return { rv32: null, rv64: null };
  }
  const rv32 = yield* runSingleRiscvDiscoverySteps(scanBytes, false);
  const rv64 = yield* runSingleRiscvDiscoverySteps(scanBytes, true);
  return { rv32, rv64 };
}

export const selectActiveRiscvSummary = (
  bundle: RiscvDiscoveryBundle,
  arch: FootprintArchitecture | null,
): RiscvStreamSummary | null => {
  if (arch === "riscv64") return bundle.rv64;
  if (arch === "riscv32") return bundle.rv32;
  if (arch === null) return bundle.rv32 ?? bundle.rv64;
  return null;
};

export const resolveRiscvTrapTableOffset = (
  mtvec: bigint | null,
  baseVal: bigint,
  artifactSizeBytes: number,
): number | null => {
  if (mtvec === null || mtvec < baseVal || mtvec > 0xffff_ffffn) return null;
  const off = mtvec - baseVal;
  if ((off & 0x3n) !== 0n || off + 4n > BigInt(artifactSizeBytes)) return null;
  return Number(off);
};

const makeSingleRiscvCandidate = (
  arch: "riscv32" | "riscv64",
  summary: RiscvStreamSummary,
  options: {
    readonly architectureHint: FootprintArchitecture | null;
    readonly baseAddressHint: bigint | null;
    readonly scanOffset: number;
    readonly scoreOverride?: number;
    readonly noteDetail?: string;
  },
): FootprintArchitectureCandidate => {
  const base = options.baseAddressHint ?? summary.derivedBase;
  const entry = options.scanOffset === 0 ? options.baseAddressHint : null;
  const defaultScore = Math.min(
    95,
    65 +
      summary.riscvSignals * 4 +
      Math.min(2, summary.widthSpecificSignals) * 2,
  );
  const baseNote = `Observed ${String(summary.riscvSignals)} RISC-V LUI+load/store and machine-mode CSR (mtvec/mstatus/mie/pmp) idioms`;
  return {
    architecture: arch,
    endianness: "little",
    candidate_base_address: base === null ? null : formatFootprintHex(base),
    initial_stack_pointer:
      summary.entrySp === null ? null : formatFootprintHex(summary.entrySp),
    entry_address: entry === null ? null : formatFootprintHex(entry),
    score: options.scoreOverride ?? defaultScore,
    basis:
      options.architectureHint === arch
        ? "caller_hint"
        : "instruction_stream_heuristic",
    supporting_observations: [
      options.noteDetail === undefined
        ? baseNote
        : `${baseNote}; ${options.noteDetail}`,
    ],
  };
};

const buildUnhintedRiscvCandidates = (
  bundle: RiscvDiscoveryBundle,
  options: {
    readonly architectureHint: FootprintArchitecture | null;
    readonly baseAddressHint: bigint | null;
    readonly scanOffset: number;
  },
): FootprintArchitectureCandidate[] => {
  const { rv32, rv64 } = bundle;
  const has32 = rv32 !== null && rv32.riscvSignals >= 3;
  const has64 = rv64 !== null && rv64.riscvSignals >= 3;
  const w32 = rv32?.widthSpecificSignals ?? 0;
  const w64 = rv64?.widthSpecificSignals ?? 0;
  if (has64 && w64 > 0 && w32 === 0) {
    return [
      makeSingleRiscvCandidate("riscv64", rv64, {
        ...options,
        noteDetail: `detected ${String(w64)} RV64 width-specific instruction(s)`,
      }),
    ];
  }
  if (has32 && w32 > 0 && w64 === 0) {
    return [
      makeSingleRiscvCandidate("riscv32", rv32, {
        ...options,
        noteDetail: `detected ${String(w32)} RV32-specific CSR reference(s)`,
      }),
    ];
  }
  if (!has32) {
    return has64 ? [makeSingleRiscvCandidate("riscv64", rv64, options)] : [];
  }
  const primary = makeSingleRiscvCandidate("riscv32", rv32, options);
  if (!has64) return [primary];
  return [
    primary,
    makeSingleRiscvCandidate("riscv64", rv64, {
      ...options,
      scoreOverride: Math.max(50, primary.score - 4),
      noteDetail:
        "preserved alongside riscv32 because observed instructions are valid in both XLEN=32 and XLEN=64",
    }),
  ];
};

export const buildRiscvFootprintCandidates = (
  bundle: RiscvDiscoveryBundle,
  options: {
    readonly architectureHint: FootprintArchitecture | null;
    readonly baseAddressHint: bigint | null;
    readonly scanOffset: number;
  },
): FootprintArchitectureCandidate[] => {
  const { architectureHint: hint } = options;
  if (hint === "riscv32") {
    return bundle.rv32 !== null && bundle.rv32.riscvSignals >= 3
      ? [makeSingleRiscvCandidate("riscv32", bundle.rv32, options)]
      : [];
  }
  if (hint === "riscv64") {
    return bundle.rv64 !== null && bundle.rv64.riscvSignals >= 3
      ? [makeSingleRiscvCandidate("riscv64", bundle.rv64, options)]
      : [];
  }
  return hint === null ? buildUnhintedRiscvCandidates(bundle, options) : [];
};
