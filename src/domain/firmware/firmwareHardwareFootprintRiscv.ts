const signExtend32 = (val: number, bits: number): bigint =>
  BigInt((val << (32 - bits)) >> (32 - bits));

export interface SubsystemFlags {
  vectorTable: boolean;
  timersOrIrqs: boolean;
  mpuOrPmp: boolean;
  watchdog: boolean;
  fpuSetup: boolean;
}

export interface RiscvFootprintState {
  readonly isRv64: boolean;
  readonly rvLuiRegs: Map<number, bigint>;
  readonly rvUpperRegs?: Set<number>;
  readonly rvMmioOrigins?: Map<number, number>;
  insnCount?: number;
  readonly seenCsrs?: Set<number>;
  riscvSignals: number;
  widthSpecificSignals?: number;
  riscvDerivedBase: bigint | null;
  riscvMtvecAddress: bigint | null;
  riscvCurrentMtvec?: bigint | null;
  riscvEntrySp: bigint | null;
  riscvSpPendingLow?: boolean;
  readonly flags: SubsystemFlags;
  readonly shouldStop?: () => boolean;
  readonly onMmioAddress: (addr: bigint, mmioWin?: number | null) => void;
}

const isFromUpper = (s: RiscvFootprintState, reg: number): boolean =>
  s.rvUpperRegs === undefined || s.rvUpperRegs.has(reg);

const mmioWindowFor = (s: RiscvFootprintState, reg: number): number | null => {
  const o = s.rvMmioOrigins?.get(reg);
  return o === undefined ? null : (s.insnCount ?? 1) - o;
};

const copyMmioOrigin = (
  s: RiscvFootprintState,
  dst: number,
  o: number | undefined,
): void => {
  if (o !== undefined) s.rvMmioOrigins?.set(dst, o);
  else s.rvMmioOrigins?.delete(dst);
};

const setRvReg = (
  state: RiscvFootprintState,
  reg: number,
  val: bigint,
  fromUpper: boolean,
): void => {
  state.rvLuiRegs.set(reg, val);
  if (fromUpper) state.rvUpperRegs?.add(reg);
  else {
    state.rvUpperRegs?.delete(reg);
    state.rvMmioOrigins?.delete(reg);
  }
};

const deleteRvReg = (state: RiscvFootprintState, reg: number): void => {
  state.rvLuiRegs.delete(reg);
  state.rvUpperRegs?.delete(reg);
  state.rvMmioOrigins?.delete(reg);
  if (reg === 2) state.riscvSpPendingLow = false;
};

const clearRvRegs = (state: RiscvFootprintState): void => {
  state.rvLuiRegs.clear();
  state.rvUpperRegs?.clear();
  state.rvMmioOrigins?.clear();
  state.riscvSpPendingLow = false;
};

const applySpLowOffset = (state: RiscvFootprintState, eff: bigint): void => {
  if (
    state.riscvEntrySp !== null &&
    (state.riscvSpPendingLow === true || state.riscvSpPendingLow === undefined)
  ) {
    state.riscvEntrySp = eff;
    state.riscvSpPendingLow = false;
  }
};

const archMaskOf = (state: RiscvFootprintState): bigint =>
  state.isRv64 ? 0xffff_ffff_ffff_ffffn : 0xffff_ffffn;

const signExtendWord32ToArch = (
  state: RiscvFootprintState,
  val: bigint,
): bigint => {
  const signed32 = BigInt(Number(val & 0xffff_ffffn) | 0);
  return state.isRv64 ? signed32 & 0xffff_ffff_ffff_ffffn : val & 0xffff_ffffn;
};

const CORE_CSRS = new Set([0x100, 0x300, 0x304, 0x305, 0x341, 0x342]);
const FP_CSRS = new Set([0x001, 0x002, 0x003]);
const isRv32OnlyCsr = (csr: number): boolean =>
  csr === 0x310 || (csr >= 0x3a0 && csr <= 0x3af && (csr & 1) === 1);

const recordResolvedMtvec = (
  state: RiscvFootprintState,
  mtvecVal: bigint,
): void => {
  const trapBase = mtvecVal & ~0x3n & archMaskOf(state);
  state.riscvMtvecAddress = trapBase;
  if (trapBase > 0n) {
    const pagePrefixMask = state.isRv64 ? 0xffff_ffff_fff0_0000n : 0xfff0_0000n;
    state.riscvDerivedBase ??= trapBase & pagePrefixMask;
  }
};

const applyRiscvMtvecEffect = (
  state: RiscvFootprintState,
  funct3: number,
  rs1: number,
): void => {
  const isImmediate = funct3 >= 5;
  const op = isImmediate ? funct3 - 4 : funct3;
  const operand = isImmediate
    ? BigInt(rs1)
    : rs1 === 0
      ? 0n
      : state.rvLuiRegs.get(rs1);
  if (op === 1) {
    state.riscvCurrentMtvec = operand ?? null;
    if (operand !== undefined) recordResolvedMtvec(state, operand);
    return;
  }
  if (operand === 0n) return;
  const prev = state.riscvCurrentMtvec ?? null;
  if (prev === null || operand === undefined) {
    state.riscvCurrentMtvec = null;
    return;
  }
  const next =
    op === 2 ? (prev | operand) & archMaskOf(state) : prev & ~operand;
  state.riscvCurrentMtvec = next;
  recordResolvedMtvec(state, next);
};

const applyRiscvCsrWriteEffect = (
  state: RiscvFootprintState,
  csr: number,
  funct3: number,
  rs1: number,
): void => {
  if (csr === 0x305) {
    applyRiscvMtvecEffect(state, funct3, rs1);
    return;
  }
  if (csr !== 0x300 && csr !== 0x100) return;
  const srcVal =
    funct3 >= 5 ? BigInt(rs1) : rs1 === 0 ? 0n : state.rvLuiRegs.get(rs1);
  if (
    srcVal !== undefined &&
    (funct3 === 1 ||
      funct3 === 5 ||
      ((funct3 === 2 || funct3 === 6) && rs1 !== 0)) &&
    (srcVal & 0x6000n) !== 0n
  ) {
    state.flags.fpuSetup = true;
  }
};

const isNoOpMaskCsr = (funct3: number, rd: number, rs1: number): boolean =>
  rd === 0 && rs1 === 0 && (funct3 === 2 || funct3 === 3 || funct3 >= 6);

const isRiscvPmpCsr = (csr: number, isRv64: boolean): boolean =>
  (csr >= 0x3b0 && csr <= 0x3ef) ||
  (csr >= 0x3a0 && csr <= 0x3af && (!isRv64 || (csr & 1) === 0));

const inspectRiscvCsr = (
  state: RiscvFootprintState,
  word: number,
  rd: number,
): void => {
  const csr = (word >>> 20) & 0xfff;
  const funct3 = (word >>> 12) & 0x7;
  const rs1 = (word >>> 15) & 0x1f;
  if (isNoOpMaskCsr(funct3, rd, rs1)) return;
  const isFpCsr = FP_CSRS.has(csr);
  const isRv32Csr = !state.isRv64 && isRv32OnlyCsr(csr);
  const isPmp = isRiscvPmpCsr(csr, state.isRv64);
  if (!CORE_CSRS.has(csr) && !isRv32Csr && !isPmp && !isFpCsr) return;

  if (isRv32Csr)
    state.widthSpecificSignals = (state.widthSpecificSignals ?? 0) + 1;
  if (state.seenCsrs === undefined || !state.seenCsrs.has(csr)) {
    state.seenCsrs?.add(csr);
    state.riscvSignals += isFpCsr ? 2 : 3;
  }
  if (isFpCsr) state.flags.fpuSetup = true;
  if (csr === 0x305) state.flags.vectorTable = true;
  if (csr === 0x304) state.flags.timersOrIrqs = true;
  if (isPmp) state.flags.mpuOrPmp = true;
  applyRiscvCsrWriteEffect(state, csr, funct3, rs1);
};

const applyRiscvUpperOffset = (
  state: RiscvFootprintState,
  op: {
    readonly rd: number;
    readonly rs1: number;
    readonly eff: bigint;
    readonly mmioSynthSupported: boolean;
    readonly emitsSynthesis: boolean;
  },
): void => {
  const fromUpper = isFromUpper(state, op.rs1);
  const origin = state.rvMmioOrigins?.get(op.rs1);
  const win =
    op.mmioSynthSupported && op.emitsSynthesis
      ? mmioWindowFor(state, op.rs1)
      : null;
  const isSpSelfUpdate = op.rd === 2 && op.rs1 === 2;
  if (fromUpper && !isSpSelfUpdate) state.onMmioAddress(op.eff, win);
  if (op.rd !== 0) {
    setRvReg(state, op.rd, op.eff, fromUpper);
    copyMmioOrigin(state, op.rd, op.mmioSynthSupported ? origin : undefined);
  }
  if (isSpSelfUpdate && fromUpper) applySpLowOffset(state, op.eff);
};

const inspectRiscvOpImm = (
  state: RiscvFootprintState,
  word: number,
  isWordOp: boolean,
): void => {
  const rd = (word >>> 7) & 0x1f;
  const funct3 = (word >>> 12) & 0x7;
  const rs1 = (word >>> 15) & 0x1f;
  const baseVal = rs1 === 0 ? undefined : state.rvLuiRegs.get(rs1);
  const imm12 = signExtend32(word >>> 20, 12);
  const mask = archMaskOf(state);

  if (funct3 === 0 && baseVal !== undefined) {
    const rawSum = baseVal + imm12;
    const eff = isWordOp
      ? signExtendWord32ToArch(state, rawSum)
      : rawSum & mask;
    applyRiscvUpperOffset(state, {
      rd,
      rs1,
      eff,
      mmioSynthSupported: !isWordOp,
      emitsSynthesis: rd !== 0 && imm12 !== 0n,
    });
    return;
  }
  if (funct3 === 6 && !isWordOp && baseVal !== undefined && imm12 >= 0n) {
    applyRiscvUpperOffset(state, {
      rd,
      rs1,
      eff: (baseVal | imm12) & mask,
      mmioSynthSupported: false,
      emitsSynthesis: false,
    });
    return;
  }
  if (funct3 === 0 && rs1 === 0 && rd !== 0) {
    const small = isWordOp
      ? signExtendWord32ToArch(state, imm12)
      : imm12 & mask;
    setRvReg(state, rd, small, false);
    return;
  }
  if (rd !== 0) deleteRvReg(state, rd);
};

const isValidRiscvMemFunct3 = (
  funct3: number,
  isStore: boolean,
  isRv64: boolean,
): boolean => {
  if (isStore) return funct3 <= (isRv64 ? 3 : 2);
  if (funct3 <= 2 || funct3 === 4 || funct3 === 5) return true;
  return isRv64 && (funct3 === 3 || funct3 === 6);
};

const inspectRiscvMemory = (
  state: RiscvFootprintState,
  word: number,
  isStore: boolean,
): void => {
  const rd = (word >>> 7) & 0x1f;
  const funct3 = (word >>> 12) & 0x7;
  const rs1 = (word >>> 15) & 0x1f;
  const baseVal =
    rs1 !== 0 && isFromUpper(state, rs1) ? state.rvLuiRegs.get(rs1) : undefined;
  if (
    isValidRiscvMemFunct3(funct3, isStore, state.isRv64) &&
    baseVal !== undefined
  ) {
    const delta = isStore
      ? signExtend32(((word >>> 25) << 5) | rd, 12)
      : signExtend32(word >>> 20, 12);
    state.onMmioAddress(
      (baseVal + delta) & archMaskOf(state),
      mmioWindowFor(state, rs1),
    );
    state.riscvSignals += 1;
  }
  if (!isStore && rd !== 0) deleteRvReg(state, rd);
};

const inspectRiscvLui = (
  state: RiscvFootprintState,
  word: number,
  rd: number,
): void => {
  const rawUpper32 = (word & 0xffff_f000) >>> 0;
  const upper = state.isRv64
    ? BigInt(rawUpper32 | 0) & 0xffff_ffff_ffff_ffffn
    : BigInt(rawUpper32);
  if (rd !== 0) {
    setRvReg(state, rd, upper, true);
    state.rvMmioOrigins?.set(rd, state.insnCount ?? 1);
  }
  if (rd === 2 && rawUpper32 >= 0x2000_0000 && rawUpper32 <= 0x9000_0000) {
    state.riscvSignals += 2;
    if (state.riscvEntrySp === null) {
      state.riscvEntrySp = upper;
      state.riscvSpPendingLow = true;
    }
  }
};

const inspectRiscvSystem = (
  state: RiscvFootprintState,
  word: number,
  rd: number,
  funct3: number,
): void => {
  if ((funct3 >= 1 && funct3 <= 3) || (funct3 >= 5 && funct3 <= 7)) {
    inspectRiscvCsr(state, word, rd);
    if (rd !== 0) deleteRvReg(state, rd);
    return;
  }
  clearRvRegs(state);
};

const RV_NON_INT_OPCODES = new Set([0x07, 0x0f, 0x27, 0x43, 0x47, 0x4b, 0x4f]);

const writesRiscvIntegerRd = (opcode: number, word: number): boolean => {
  if (RV_NON_INT_OPCODES.has(opcode)) return false;
  if (opcode !== 0x53) return true;
  const funct5 = word >>> 27;
  return funct5 === 0x14 || funct5 === 0x18 || funct5 === 0x1c;
};

export const inspectRiscvWord = (
  state: RiscvFootprintState,
  word: number,
): void => {
  const opcode = word & 0x7f;
  const rd = (word >>> 7) & 0x1f;
  if (opcode === 0x37) return inspectRiscvLui(state, word, rd);
  if (opcode === 0x13 || (opcode === 0x1b && state.isRv64)) {
    return inspectRiscvOpImm(state, word, opcode === 0x1b);
  }
  if (opcode === 0x03 || opcode === 0x23) {
    return inspectRiscvMemory(state, word, opcode === 0x23);
  }
  if (opcode === 0x63 || opcode === 0x6f || opcode === 0x67) {
    return clearRvRegs(state);
  }
  if (opcode === 0x73) {
    return inspectRiscvSystem(state, word, rd, (word >>> 12) & 0x7);
  }
  if (rd !== 0 && writesRiscvIntegerRd(opcode, word)) deleteRvReg(state, rd);
};

const inspectRvcAddi16Sp = (
  state: RiscvFootprintState,
  hw: number,
  mask: bigint,
): void => {
  const raw10 =
    (((hw >>> 12) & 1) << 9) |
    (((hw >>> 3) & 3) << 7) |
    (((hw >>> 5) & 1) << 6) |
    (((hw >>> 2) & 1) << 5) |
    (((hw >>> 6) & 1) << 4);
  const imm10 = signExtend32(raw10, 10);
  const prev = state.rvLuiRegs.get(2);
  if (imm10 === 0n || prev === undefined) {
    deleteRvReg(state, 2);
    return;
  }
  const fromUpper = isFromUpper(state, 2);
  const eff = (prev + imm10) & mask;
  setRvReg(state, 2, eff, fromUpper);
  if (fromUpper) applySpLowOffset(state, eff);
};

const inspectRvcAddi = (
  state: RiscvFootprintState,
  rd: number,
  imm6: bigint,
  isWord: boolean,
): void => {
  if (!isWord && imm6 === 0n && rd !== 2) return;
  const prev = state.rvLuiRegs.get(rd);
  if (prev === undefined) {
    deleteRvReg(state, rd);
    return;
  }
  const fromUpper = isFromUpper(state, rd);
  const eff = isWord
    ? signExtendWord32ToArch(state, prev + imm6)
    : (prev + imm6) & archMaskOf(state);
  const win = !isWord && imm6 !== 0n ? mmioWindowFor(state, rd) : null;
  if (fromUpper && rd !== 2) state.onMmioAddress(eff, win);
  setRvReg(state, rd, eff, fromUpper);
  if (isWord) state.rvMmioOrigins?.delete(rd);
  if (rd === 2 && fromUpper) applySpLowOffset(state, eff);
};

const inspectRvcAddiOrLui = (
  state: RiscvFootprintState,
  hw: number,
  f3: number,
): void => {
  const rd = (hw >>> 7) & 0x1f;
  if (rd === 0) return;
  const mask = archMaskOf(state);
  const imm6 = signExtend32((((hw >>> 12) & 1) << 5) | ((hw >>> 2) & 0x1f), 6);
  if (f3 === 0 || (f3 === 1 && state.isRv64)) {
    inspectRvcAddi(state, rd, imm6, f3 === 1);
    return;
  }
  if (f3 === 2) {
    setRvReg(state, rd, imm6 & mask, false);
    return;
  }
  if (rd === 2) {
    inspectRvcAddi16Sp(state, hw, mask);
    return;
  }
  const nzimm = signExtend32(
    (((hw >>> 12) & 1) << 17) | (((hw >>> 2) & 0x1f) << 12),
    18,
  );
  if (nzimm !== 0n) {
    setRvReg(state, rd, nzimm & mask, true);
    state.rvMmioOrigins?.set(rd, state.insnCount ?? 1);
  } else deleteRvReg(state, rd);
};

const inspectRvcQuadrant1 = (state: RiscvFootprintState, hw: number): void => {
  const f3 = (hw >>> 13) & 0x7;
  if (f3 === 5 || f3 === 6 || f3 === 7 || (f3 === 1 && !state.isRv64)) {
    clearRvRegs(state);
    return;
  }
  if (f3 === 0 || f3 === 1 || f3 === 2 || f3 === 3) {
    inspectRvcAddiOrLui(state, hw, f3);
    return;
  }
  deleteRvReg(state, 8 + ((hw >>> 7) & 0x7));
};

const inspectRvcQuadrant2 = (state: RiscvFootprintState, hw: number): void => {
  const f3 = (hw >>> 13) & 0x7;
  const rd = (hw >>> 7) & 0x1f;
  const rs2 = (hw >>> 2) & 0x1f;
  if (f3 === 4) {
    if (rs2 === 0) {
      clearRvRegs(state);
    } else if (rd !== 0) {
      const src =
        ((hw >>> 12) & 1) === 0 ? state.rvLuiRegs.get(rs2) : undefined;
      if (src !== undefined) {
        setRvReg(state, rd, src, isFromUpper(state, rs2));
        copyMmioOrigin(state, rd, state.rvMmioOrigins?.get(rs2));
      } else deleteRvReg(state, rd);
    }
    return;
  }
  if ((f3 === 0 || f3 === 2 || (f3 === 3 && state.isRv64)) && rd !== 0) {
    deleteRvReg(state, rd);
  }
};

export const inspectRiscvCompressed = (
  state: RiscvFootprintState,
  hw: number,
): void => {
  if (hw === 0) {
    clearRvRegs(state);
    return;
  }
  const q = hw & 0x3;
  const f3 = (hw >>> 13) & 0x7;
  if (q === 0) {
    const rs1p = 8 + ((hw >>> 7) & 0x7);
    const rdp = 8 + ((hw >>> 2) & 0x7);
    const isWordMem = f3 === 2 || f3 === 6;
    const isDwordMem = state.isRv64 && (f3 === 3 || f3 === 7);
    const baseVal =
      (isWordMem || isDwordMem) && isFromUpper(state, rs1p)
        ? state.rvLuiRegs.get(rs1p)
        : undefined;
    if (baseVal !== undefined) {
      const uimm = isWordMem
        ? (((hw >>> 5) & 1) << 6) |
          (((hw >>> 10) & 7) << 3) |
          (((hw >>> 6) & 1) << 2)
        : (((hw >>> 5) & 3) << 6) | (((hw >>> 10) & 7) << 3);
      state.onMmioAddress(
        (baseVal + BigInt(uimm)) & archMaskOf(state),
        mmioWindowFor(state, rs1p),
      );
      state.riscvSignals += 1;
    }
    if (f3 === 0 || f3 === 2 || (f3 === 3 && state.isRv64)) {
      deleteRvReg(state, rdp);
    } else if (f3 === 4) {
      state.rvMmioOrigins?.delete(rdp);
    }
    return;
  }
  if (q === 1) {
    inspectRvcQuadrant1(state, hw);
    return;
  }
  inspectRvcQuadrant2(state, hw);
};
