import { BinaryReader } from "../binaryContainer.js";

const signExtend32 = (val: number, bits: number): bigint => {
  const shift = 32 - bits;
  return BigInt((val << shift) >> shift);
};

export interface SubsystemFlags {
  vectorTable: boolean;
  timersOrIrqs: boolean;
  mpuOrPmp: boolean;
  watchdog: boolean;
  fpuSetup: boolean;
}

export interface RiscvFootprintState {
  readonly rvLuiRegs: Map<number, bigint>;
  riscvSignals: number;
  riscvDerivedBase: bigint | null;
  riscvEntrySp: bigint | null;
  readonly flags: SubsystemFlags;
  readonly shouldStop?: () => boolean;
  readonly onMmioAddress: (addr: bigint) => void;
}

const CORE_CSRS = new Set([0x100, 0x300, 0x304, 0x305, 0x341, 0x342]);
const FP_CSRS = new Set([0x001, 0x002, 0x003]);

const isCsrWriteOrNonzeroSet = (funct3: number, rs1: number): boolean =>
  funct3 === 1 || (funct3 === 2 && rs1 !== 0);

const inspectRiscvCsr = (state: RiscvFootprintState, word: number): void => {
  const csr = (word >>> 20) & 0xfff;
  const funct3 = (word >>> 12) & 0x7;
  const rs1 = (word >>> 15) & 0x1f;
  const isFpCsr = FP_CSRS.has(csr);
  const isPmp = csr >= 0x3a0 && csr <= 0x3ef;
  if (!CORE_CSRS.has(csr) && !isPmp && !isFpCsr) return;

  state.riscvSignals += isFpCsr ? 2 : 3;
  if (isFpCsr) state.flags.fpuSetup = true;
  if (csr === 0x305) state.flags.vectorTable = true;
  if (csr === 0x304) state.flags.timersOrIrqs = true;
  if (isPmp) state.flags.mpuOrPmp = true;

  if (!isCsrWriteOrNonzeroSet(funct3, rs1)) return;
  const srcVal = rs1 === 0 ? 0n : state.rvLuiRegs.get(rs1);
  if (srcVal === undefined) return;
  if ((csr === 0x300 || csr === 0x100) && (srcVal & 0x6000n) !== 0n) {
    state.flags.fpuSetup = true;
  }
  if (csr === 0x305 && rs1 !== 0 && state.riscvDerivedBase === null) {
    state.riscvDerivedBase = srcVal & 0xfff0_0000n;
  }
};

const inspectRiscvOpImm = (state: RiscvFootprintState, word: number): void => {
  const rd = (word >>> 7) & 0x1f;
  const funct3 = (word >>> 12) & 0x7;
  const rs1 = (word >>> 15) & 0x1f;
  const baseVal = rs1 === 0 ? undefined : state.rvLuiRegs.get(rs1);
  const imm12 = signExtend32(word >>> 20, 12);

  if (funct3 === 0 && baseVal !== undefined) {
    const eff = (baseVal + imm12) & 0xffff_ffffn;
    state.onMmioAddress(eff);
    if (rd !== 0) state.rvLuiRegs.set(rd, eff);
    if (rd === 2 && rs1 === 2 && state.riscvEntrySp !== null) {
      state.riscvEntrySp = eff;
    }
    return;
  }
  if (funct3 === 6 && baseVal !== undefined && imm12 >= 0n) {
    const eff = (baseVal | imm12) & 0xffff_ffffn;
    state.onMmioAddress(eff);
    if (rd !== 0) state.rvLuiRegs.set(rd, eff);
    return;
  }
  if (funct3 === 0 && rs1 === 0 && rd !== 0) {
    state.rvLuiRegs.set(rd, imm12 & 0xffff_ffffn);
    return;
  }
  if (rd !== 0) state.rvLuiRegs.delete(rd);
};

const inspectRiscvMemory = (
  state: RiscvFootprintState,
  word: number,
  isStore: boolean,
): void => {
  const rd = (word >>> 7) & 0x1f;
  const funct3 = (word >>> 12) & 0x7;
  const rs1 = (word >>> 15) & 0x1f;
  const baseVal = rs1 === 0 ? undefined : state.rvLuiRegs.get(rs1);
  const maxWidth = isStore ? 3 : 6;
  if (funct3 <= maxWidth && baseVal !== undefined) {
    const delta = isStore
      ? signExtend32(((word >>> 25) << 5) | rd, 12)
      : signExtend32(word >>> 20, 12);
    state.onMmioAddress((baseVal + delta) & 0xffff_ffffn);
    state.riscvSignals += 1;
  }
  if (!isStore && rd !== 0) state.rvLuiRegs.delete(rd);
};

const inspectRiscvLui = (
  state: RiscvFootprintState,
  word: number,
  rd: number,
): void => {
  const upper = BigInt((word & 0xffff_f000) >>> 0);
  if (rd !== 0) state.rvLuiRegs.set(rd, upper);
  if (rd === 2 && upper >= 0x2000_0000n && upper <= 0x9000_0000n) {
    state.riscvSignals += 2;
    state.riscvEntrySp ??= upper;
  }
};

const inspectRiscvSystem = (
  state: RiscvFootprintState,
  word: number,
  rd: number,
  funct3: number,
): void => {
  if ((funct3 >= 1 && funct3 <= 3) || (funct3 >= 5 && funct3 <= 7)) {
    inspectRiscvCsr(state, word);
    if (rd !== 0) state.rvLuiRegs.delete(rd);
    return;
  }
  state.rvLuiRegs.clear();
};

export const inspectRiscvWord = (
  state: RiscvFootprintState,
  word: number,
): void => {
  const opcode = word & 0x7f;
  const rd = (word >>> 7) & 0x1f;
  if (opcode === 0x37) {
    inspectRiscvLui(state, word, rd);
    return;
  }
  if (opcode === 0x13 || opcode === 0x1b) {
    inspectRiscvOpImm(state, word);
    return;
  }
  if (opcode === 0x03 || opcode === 0x23) {
    inspectRiscvMemory(state, word, opcode === 0x23);
    return;
  }
  if (opcode === 0x63 || opcode === 0x6f || opcode === 0x67) {
    state.rvLuiRegs.clear();
    return;
  }
  if (opcode === 0x73) {
    inspectRiscvSystem(state, word, rd, (word >>> 12) & 0x7);
    return;
  }
  if (opcode !== 0x27 && opcode !== 0x0f && rd !== 0) {
    state.rvLuiRegs.delete(rd);
  }
};

const inspectRvcAddiOrLui = (
  state: RiscvFootprintState,
  hw: number,
  f3: number,
): void => {
  const rd = (hw >>> 7) & 0x1f;
  if (rd === 0) return;
  if (f3 === 0) {
    const nzimm = signExtend32(
      (((hw >>> 12) & 1) << 5) | ((hw >>> 2) & 0x1f),
      6,
    );
    if (nzimm === 0n) return;
    const prev = state.rvLuiRegs.get(rd);
    if (prev === undefined) {
      state.rvLuiRegs.delete(rd);
      return;
    }
    const eff = (prev + nzimm) & 0xffff_ffffn;
    state.onMmioAddress(eff);
    state.rvLuiRegs.set(rd, eff);
    return;
  }
  if (f3 === 2) {
    const imm = signExtend32((((hw >>> 12) & 1) << 5) | ((hw >>> 2) & 0x1f), 6);
    state.rvLuiRegs.set(rd, imm & 0xffff_ffffn);
    return;
  }
  if (rd === 2) {
    state.rvLuiRegs.delete(2);
    return;
  }
  const nzimm = signExtend32(
    (((hw >>> 12) & 1) << 17) | (((hw >>> 2) & 0x1f) << 12),
    18,
  );
  if (nzimm !== 0n) state.rvLuiRegs.set(rd, nzimm & 0xffff_ffffn);
  else state.rvLuiRegs.delete(rd);
};

const inspectRvcQuadrant1 = (
  state: RiscvFootprintState,
  hw: number,
  isRv64: boolean,
): void => {
  const f3 = (hw >>> 13) & 0x7;
  if (f3 === 5 || f3 === 6 || f3 === 7 || (f3 === 1 && !isRv64)) {
    state.rvLuiRegs.clear();
    return;
  }
  if (f3 === 0 || f3 === 2 || f3 === 3) {
    inspectRvcAddiOrLui(state, hw, f3);
    return;
  }
  if (f3 === 4) {
    state.rvLuiRegs.delete(8 + ((hw >>> 7) & 0x7));
    return;
  }
  const rd = (hw >>> 7) & 0x1f;
  if (rd !== 0) state.rvLuiRegs.delete(rd);
};

const inspectRvcQuadrant2 = (state: RiscvFootprintState, hw: number): void => {
  const f3 = (hw >>> 13) & 0x7;
  const rd = (hw >>> 7) & 0x1f;
  const rs2 = (hw >>> 2) & 0x1f;
  if (f3 === 4) {
    if (rs2 === 0) {
      state.rvLuiRegs.clear();
    } else if (rd !== 0) {
      const src =
        ((hw >>> 12) & 1) === 0 ? state.rvLuiRegs.get(rs2) : undefined;
      if (src !== undefined) state.rvLuiRegs.set(rd, src);
      else state.rvLuiRegs.delete(rd);
    }
    return;
  }
  if ((f3 === 0 || f3 === 2 || f3 === 3) && rd !== 0) {
    state.rvLuiRegs.delete(rd);
  }
};

export const inspectRiscvCompressed = (
  state: RiscvFootprintState,
  hw: number,
  isRv64: boolean,
): void => {
  const q = hw & 0x3;
  const f3 = (hw >>> 13) & 0x7;
  if (q === 0) {
    const rs1p = 8 + ((hw >>> 7) & 0x7);
    const rdp = 8 + ((hw >>> 2) & 0x7);
    const baseVal =
      f3 === 2 || f3 === 6 ? state.rvLuiRegs.get(rs1p) : undefined;
    if (baseVal !== undefined) {
      const uimm =
        (((hw >>> 5) & 1) << 6) |
        (((hw >>> 10) & 7) << 3) |
        (((hw >>> 6) & 1) << 2);
      state.onMmioAddress((baseVal + BigInt(uimm)) & 0xffff_ffffn);
      state.riscvSignals += 1;
    }
    if (f3 === 0 || f3 === 2 || f3 === 3) state.rvLuiRegs.delete(rdp);
    return;
  }
  if (q === 1) {
    inspectRvcQuadrant1(state, hw, isRv64);
    return;
  }
  inspectRvcQuadrant2(state, hw);
};

export function* walkRiscvInstructionStream(
  scanBytes: Buffer,
  state: RiscvFootprintState,
  isRv64: boolean,
): Generator<"step", void, void> {
  const reader = new BinaryReader(
    scanBytes,
    true,
    "firmware-hardware-footprint",
  );
  let nextYield = 0x4000;
  for (let pcOff = 0; pcOff + 2 <= scanBytes.length;) {
    if (state.shouldStop?.() === true) break;
    if (pcOff >= nextYield) {
      yield "step";
      nextYield = pcOff + 0x4000;
    }
    const hw = reader.u16(pcOff);
    if ((hw & 0x3) !== 0x3) {
      inspectRiscvCompressed(state, hw, isRv64);
      pcOff += 2;
    } else {
      if (pcOff + 4 > scanBytes.length) break;
      inspectRiscvWord(state, reader.u32(pcOff));
      pcOff += 4;
    }
  }
}
