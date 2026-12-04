import { BinaryReader } from "../binaryContainer.js";
import {
  applyAndTest,
  applyBitOr,
  enterInstructionOffset,
  getConstReg,
  killReg,
  recordBackwardCondBranch,
  recordControlJump,
  recordForwardCondExit,
  recordMmioLoad,
  recordMmioStore,
  setConstReg,
  signExtend32,
  stepCounterReg,
  type AccessByteWidth,
  type MicroSolverState,
} from "./firmwareRegisterBitfieldsMicroIr.js";

const riscvLoadSpec = (
  funct3: number,
  is64Bit: boolean,
): {
  readonly width: AccessByteWidth;
  readonly signExtended: boolean;
} | null => {
  if (funct3 === 0 || funct3 === 4) {
    return { width: 1, signExtended: funct3 === 0 };
  }
  if (funct3 === 1 || funct3 === 5) {
    return { width: 2, signExtended: funct3 === 1 };
  }
  if (funct3 === 2 || (funct3 === 6 && is64Bit)) {
    return { width: 4, signExtended: funct3 === 2 && is64Bit };
  }
  if (funct3 === 3 && is64Bit) return { width: 8, signExtended: false };
  return null;
};

const RV_FP_BANK_OPCODES = new Set([0x07, 0x0f, 0x27, 0x43, 0x47, 0x4b, 0x4f]);

const writesRiscvIntegerRd = (opcode: number, w: number): boolean => {
  if (RV_FP_BANK_OPCODES.has(opcode)) return false;
  if (opcode !== 0x53) return true;
  const funct5 = w >>> 27;
  return funct5 === 0x14 || funct5 === 0x18 || funct5 === 0x1c;
};

const riscvStoreWidth = (
  funct3: number,
  is64Bit: boolean,
): AccessByteWidth | null => {
  if (funct3 === 0) return 1;
  if (funct3 === 1) return 2;
  if (funct3 === 2) return 4;
  if (funct3 === 3 && is64Bit) return 8;
  return null;
};

const signExtendWord32ToArch = (val: bigint, st: MicroSolverState): bigint => {
  const low32 = Number(val & 0xffff_ffffn) | 0;
  return st.is64Bit ? BigInt(low32) & st.archMask : BigInt(low32 >>> 0);
};

const decodeRiscvImmAlu = (
  st: MicroSolverState,
  w: number,
  fileOff: number,
): void => {
  const opcode = w & 0x7f;
  const rd = (w >>> 7) & 0x1f;
  const funct3 = (w >>> 12) & 7;
  const rs1 = (w >>> 15) & 0x1f;
  const simm12 = signExtend32(w >>> 20, 12);
  const immArch = simm12 & st.archMask;

  if (funct3 === 0) {
    if (rd === rs1 && simm12 < 0n) {
      stepCounterReg(st, rd, simm12, { fileOff, setsFlags: false });
      if (opcode === 0x1b) {
        const stepped = getConstReg(st, rd);
        if (stepped !== undefined) {
          setConstReg(st, rd, signExtendWord32ToArch(stepped, st));
        }
      }
      return;
    }
    const c1 = getConstReg(st, rs1);
    if (c1 !== undefined) {
      const sum = c1 + simm12;
      setConstReg(
        st,
        rd,
        opcode === 0x1b ? signExtendWord32ToArch(sum, st) : sum,
      );
    } else {
      killReg(st, rd);
    }
    return;
  }
  if (opcode === 0x1b) {
    killReg(st, rd);
    return;
  }
  if (funct3 === 6) {
    applyBitOr(st, { dst: rd, src: rs1, mask: immArch, setsFlags: false });
    return;
  }
  if (funct3 === 7) {
    applyAndTest(st, {
      dst: rd,
      src: rs1,
      keepMask: immArch,
      setsFlags: false,
    });
    return;
  }
  killReg(st, rd);
};

const decodeRiscvRegAlu = (st: MicroSolverState, w: number): void => {
  const rd = (w >>> 7) & 0x1f;
  const funct3 = (w >>> 12) & 7;
  const funct7 = w >>> 25;
  const rs1 = (w >>> 15) & 0x1f;
  const rs2 = (w >>> 20) & 0x1f;
  const c2 = getConstReg(st, rs2);
  if (funct7 === 0 && c2 !== undefined) {
    if (funct3 === 6) {
      applyBitOr(st, { dst: rd, src: rs1, mask: c2, setsFlags: false });
      return;
    }
    if (funct3 === 7) {
      applyAndTest(st, { dst: rd, src: rs1, keepMask: c2, setsFlags: false });
      return;
    }
  }
  killReg(st, rd);
};

const decodeRiscvBranch = (
  st: MicroSolverState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  const funct3 = (w >>> 12) & 7;
  const rs1 = (w >>> 15) & 0x1f;
  const rs2 = (w >>> 20) & 0x1f;
  const raw =
    (((w >>> 31) & 1) << 12) |
    (((w >>> 7) & 1) << 11) |
    (((w >>> 25) & 0x3f) << 5) |
    (((w >>> 8) & 0xf) << 1);
  const disp = Number(signExtend32(raw, 13));
  const targetOff = loc.fileOff + disp;
  if (rs1 === rs2) {
    if (funct3 === 0 || funct3 === 5 || funct3 === 7) {
      recordControlJump(st, disp > 0 ? targetOff : undefined);
    }
    return;
  }
  if (disp > 0) st.joinOffsets.add(targetOff);
  if ((funct3 !== 0 && funct3 !== 1) || (rs1 !== 0 && rs2 !== 0)) return;
  const condReg = rs2 === 0 ? rs1 : rs2;
  if (disp > 0) {
    recordForwardCondExit(st, targetOff, condReg);
  } else if (disp < 0 && targetOff >= st.ctx.scanOffset) {
    recordBackwardCondBranch(st, {
      fileOff: loc.fileOff,
      pc: loc.pc,
      targetOffset: targetOff,
      branchWhenZero: funct3 === 0,
      condSource: condReg,
    });
  }
};

const decodeRiscvJalOrCtrl = (
  st: MicroSolverState,
  w: number,
  fileOff: number,
): boolean => {
  const opcode = w & 0x7f;
  if (opcode === 0x6f) {
    const raw =
      (((w >>> 31) & 1) << 20) |
      (((w >>> 12) & 0xff) << 12) |
      (((w >>> 20) & 1) << 11) |
      (((w >>> 21) & 0x3ff) << 1);
    const disp = Number(signExtend32(raw, 21));
    recordControlJump(st, disp > 0 ? fileOff + disp : undefined);
    return true;
  }
  if (opcode === 0x67) {
    recordControlJump(st);
    return true;
  }
  if (opcode === 0x73) {
    if (((w >>> 12) & 7) === 0) recordControlJump(st);
    else killReg(st, (w >>> 7) & 0x1f);
    return true;
  }
  return false;
};

const decodeRiscvWord = (
  st: MicroSolverState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  if (decodeRiscvJalOrCtrl(st, w, loc.fileOff)) return;
  const opcode = w & 0x7f;
  const rd = (w >>> 7) & 0x1f;
  const funct3 = (w >>> 12) & 7;
  const rs1 = (w >>> 15) & 0x1f;
  const rs2 = (w >>> 20) & 0x1f;

  if (opcode === 0x37) {
    const immSigned32 = (w & 0xffff_f000) | 0;
    const val = st.is64Bit
      ? BigInt(immSigned32) & st.archMask
      : BigInt(immSigned32 >>> 0);
    setConstReg(st, rd, val);
    return;
  }
  if (opcode === 0x17) {
    const immSigned32 = (w & 0xffff_f000) | 0;
    const upper = st.is64Bit ? BigInt(immSigned32) : BigInt(immSigned32 >>> 0);
    setConstReg(st, rd, loc.pc + upper);
    return;
  }
  if (opcode === 0x13 || (opcode === 0x1b && st.is64Bit)) {
    decodeRiscvImmAlu(st, w, loc.fileOff);
    return;
  }
  if (opcode === 0x33) {
    decodeRiscvRegAlu(st, w);
    return;
  }
  if (opcode === 0x03) {
    const loadSpec = riscvLoadSpec(funct3, st.is64Bit);
    const c1 = getConstReg(st, rs1);
    if (loadSpec !== null && c1 !== undefined) {
      const addr = (c1 + signExtend32(w >>> 20, 12)) & st.archMask;
      recordMmioLoad(st, {
        fileOff: loc.fileOff,
        dst: rd,
        addr,
        accessBytes: loadSpec.width,
        signExtended: loadSpec.signExtended,
      });
    } else {
      killReg(st, rd);
    }
    return;
  }
  if (opcode === 0x23) {
    const width = riscvStoreWidth(funct3, st.is64Bit);
    const c1 = getConstReg(st, rs1);
    if (width !== null && c1 !== undefined) {
      const disp = signExtend32(((w >>> 25) << 5) | rd, 12);
      recordMmioStore(st, {
        fileOff: loc.fileOff,
        pc: loc.pc,
        srcValReg: rs2,
        addr: (c1 + disp) & st.archMask,
        accessBytes: width,
      });
    }
    return;
  }
  if (opcode === 0x63) {
    decodeRiscvBranch(st, w, loc);
    return;
  }
  if (writesRiscvIntegerRd(opcode, w)) {
    killReg(st, rd);
  }
};

const decodeRvcJumpOffset = (hw: number): number => {
  const raw =
    (((hw >>> 12) & 1) << 11) |
    (((hw >>> 8) & 1) << 10) |
    (((hw >>> 9) & 3) << 8) |
    (((hw >>> 6) & 1) << 7) |
    (((hw >>> 7) & 1) << 6) |
    (((hw >>> 2) & 1) << 5) |
    (((hw >>> 11) & 1) << 4) |
    (((hw >>> 3) & 7) << 1);
  return Number(signExtend32(raw, 12));
};

const decodeRvcQuadrant1BranchOrJump = (
  st: MicroSolverState,
  hw: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): boolean => {
  const f3 = (hw >>> 13) & 7;
  if (f3 === 6 || f3 === 7) {
    const rs1p = 8 + ((hw >>> 7) & 7);
    const raw =
      (((hw >>> 12) & 1) << 8) |
      (((hw >>> 5) & 3) << 6) |
      (((hw >>> 2) & 1) << 5) |
      (((hw >>> 10) & 3) << 3) |
      (((hw >>> 3) & 3) << 1);
    const disp = Number(signExtend32(raw, 9));
    const targetOff = loc.fileOff + disp;
    if (disp > 0) {
      recordForwardCondExit(st, targetOff, rs1p);
    } else if (disp < 0 && targetOff >= st.ctx.scanOffset) {
      recordBackwardCondBranch(st, {
        fileOff: loc.fileOff,
        pc: loc.pc,
        targetOffset: targetOff,
        branchWhenZero: f3 === 6,
        condSource: rs1p,
      });
    }
    return true;
  }
  if (f3 === 5 || (f3 === 1 && !st.is64Bit)) {
    const disp = decodeRvcJumpOffset(hw);
    recordControlJump(st, disp > 0 ? loc.fileOff + disp : undefined);
    return true;
  }
  return false;
};

const decodeRvcQuadrant1 = (
  st: MicroSolverState,
  hw: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  if (decodeRvcQuadrant1BranchOrJump(st, hw, loc)) return;
  const f3 = (hw >>> 13) & 7;
  const rd = (hw >>> 7) & 0x1f;
  if (f3 === 0) {
    const nzimm = signExtend32(
      (((hw >>> 12) & 1) << 5) | ((hw >>> 2) & 0x1f),
      6,
    );
    if (rd !== 0 && nzimm !== 0n) {
      if (nzimm < 0n) {
        stepCounterReg(st, rd, nzimm, {
          fileOff: loc.fileOff,
          setsFlags: false,
        });
      } else {
        const prev = getConstReg(st, rd);
        if (prev !== undefined) setConstReg(st, rd, prev + nzimm);
        else killReg(st, rd);
      }
    }
    return;
  }
  if (f3 === 2) {
    const imm = signExtend32((((hw >>> 12) & 1) << 5) | ((hw >>> 2) & 0x1f), 6);
    setConstReg(st, rd, imm);
    return;
  }
  if (f3 === 3) {
    if (rd !== 0 && rd !== 2) {
      const nzimm = signExtend32(
        (((hw >>> 12) & 1) << 17) | (((hw >>> 2) & 0x1f) << 12),
        18,
      );
      if (nzimm !== 0n) setConstReg(st, rd, nzimm);
      else killReg(st, rd);
    } else {
      killReg(st, rd);
    }
    return;
  }
  if (f3 === 4) {
    const rdp = 8 + ((hw >>> 7) & 7);
    if (((hw >>> 10) & 3) === 2) {
      const imm = signExtend32(
        (((hw >>> 12) & 1) << 5) | ((hw >>> 2) & 0x1f),
        6,
      );
      applyAndTest(st, {
        dst: rdp,
        src: rdp,
        keepMask: imm,
        setsFlags: false,
      });
    } else {
      killReg(st, rdp);
    }
    return;
  }
  killReg(st, rd);
};

const decodeRvcQuadrant0 = (
  st: MicroSolverState,
  hw: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  const f3 = (hw >>> 13) & 7;
  const rs1p = 8 + ((hw >>> 7) & 7);
  const rdp = 8 + ((hw >>> 2) & 7);
  const uimm =
    (((hw >>> 5) & 1) << 6) |
    (((hw >>> 10) & 7) << 3) |
    (((hw >>> 6) & 1) << 2);
  const base = getConstReg(st, rs1p);
  if (f3 === 2 && base !== undefined) {
    recordMmioLoad(st, {
      fileOff: loc.fileOff,
      dst: rdp,
      addr: (base + BigInt(uimm)) & st.archMask,
      accessBytes: 4,
      signExtended: st.is64Bit,
    });
    return;
  }
  if (f3 === 6 && base !== undefined) {
    recordMmioStore(st, {
      fileOff: loc.fileOff,
      pc: loc.pc,
      srcValReg: rdp,
      addr: (base + BigInt(uimm)) & st.archMask,
      accessBytes: 4,
    });
    return;
  }
  if (f3 === 0 || f3 === 2 || (f3 === 3 && st.is64Bit)) killReg(st, rdp);
};

const decodeRvcQuadrant2 = (st: MicroSolverState, hw: number): void => {
  const f3 = (hw >>> 13) & 7;
  const rd = (hw >>> 7) & 0x1f;
  const rs2 = (hw >>> 2) & 0x1f;
  if (f3 === 4) {
    if (rs2 === 0) {
      recordControlJump(st);
    } else if (rd !== 0) {
      const c = ((hw >>> 12) & 1) === 0 ? getConstReg(st, rs2) : undefined;
      if (c !== undefined) setConstReg(st, rd, c);
      else killReg(st, rd);
    }
    return;
  }
  if (f3 === 0 || f3 === 2 || (f3 === 3 && st.is64Bit)) killReg(st, rd);
};

const decodeRvcHalfword = (
  st: MicroSolverState,
  hw: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  const q = hw & 3;
  if (q === 0) decodeRvcQuadrant0(st, hw, loc);
  else if (q === 1) decodeRvcQuadrant1(st, hw, loc);
  else decodeRvcQuadrant2(st, hw);
};

export function* decodeRiscvStream(
  st: MicroSolverState,
): Generator<"step", number, void> {
  const reader = new BinaryReader(
    st.ctx.scanBytes,
    true,
    "firmware-register-bitfields",
  );
  let off = 0;
  let nextYield = 0x2000;
  while (off + 2 <= st.ctx.scanBytes.length) {
    if (off >= nextYield) {
      yield "step";
      nextYield = off + 0x2000;
    }
    const hw = reader.u16(off);
    const fileOff = st.ctx.scanOffset + off;
    const loc = { fileOff, pc: st.ctx.baseAddress + BigInt(fileOff) };
    if ((hw & 3) !== 3) {
      enterInstructionOffset(st, fileOff);
      decodeRvcHalfword(st, hw, loc);
      off += 2;
      continue;
    }
    if (off + 4 > st.ctx.scanBytes.length) break;
    enterInstructionOffset(st, fileOff);
    decodeRiscvWord(st, reader.u32(off), loc);
    off += 4;
  }
  return off;
}
