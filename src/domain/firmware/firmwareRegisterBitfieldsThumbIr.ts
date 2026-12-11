import { BinaryReader } from "../binaryContainer.js";
import {
  emitMmioAccess,
  killRegMask,
  readPoolWord,
} from "./firmwareRegisterBitfieldsArmShared.js";
import {
  applyAndTest,
  applyBitClear,
  applyBitOr,
  enterInstructionOffset,
  getConstReg,
  killReg,
  recordBackwardCondBranch,
  recordControlJump,
  recordForwardCondExit,
  resetControlFlowState,
  setConstReg,
  signExtend32,
  stepCounterReg,
  type AccessByteWidth,
  type FrontendScanContext,
  type MicroSolverState,
} from "./firmwareRegisterBitfieldsMicroIr.js";

const readThumbPcLiteral = (
  ctx: FrontendScanContext,
  pc: bigint,
  signedDisp: bigint,
): number | null => {
  const off = ((pc + 4n) & ~3n) + signedDisp - ctx.baseAddress;
  return off >= 0n && off <= 0x1f_ffff_ffff_ffffn
    ? readPoolWord(ctx, Number(off))
    : null;
};

const expandThumbModifiedImm = (
  i: number,
  imm3: number,
  imm8: number,
): bigint => {
  const code = (i << 11) | (imm3 << 8) | imm8;
  const top = code >>> 8;
  if (top === 0) return BigInt(imm8 >>> 0);
  if (top === 1) return BigInt(((imm8 << 16) | imm8) >>> 0);
  if (top === 2) return BigInt(((imm8 << 24) | (imm8 << 8)) >>> 0);
  if (top === 3) return BigInt(Math.imul(imm8, 0x0101_0101) >>> 0);
  const rot = code >>> 7;
  const unrot = 0x80 | (imm8 & 0x7f);
  return BigInt(((unrot >>> rot) | (unrot << (32 - rot))) >>> 0);
};

const decodeThumb32Bitwise = (
  st: MicroSolverState,
  hw1: number,
  hw2: number,
): boolean => {
  if ((hw2 & 0x8000) !== 0) return false;
  const rn = hw1 & 0xf;
  const rd = (hw2 >>> 8) & 0xf;
  const setsFlags = (hw1 & 0x0010) !== 0;
  const imm = expandThumbModifiedImm(
    (hw1 >>> 10) & 1,
    (hw2 >>> 12) & 7,
    hw2 & 0xff,
  );
  if ((hw1 & 0xfbe0) === 0xf040) {
    if (rn === 0xf) {
      if (setsFlags) st.flags = null;
      if (rd !== 0xf) setConstReg(st, rd, imm);
    } else {
      applyBitOr(st, { dst: rd, src: rn, mask: imm, setsFlags });
    }
    return true;
  }
  if ((hw1 & 0xfbe0) === 0xf020) {
    applyBitClear(st, { dst: rd, src: rn, clearMask: imm, setsFlags });
    return true;
  }
  if ((hw1 & 0xfbe0) === 0xf000) {
    applyAndTest(st, {
      dst: rd === 0xf ? null : rd,
      src: rn,
      keepMask: imm,
      setsFlags: setsFlags || rd === 0xf,
    });
    return true;
  }
  return false;
};

const thumb32MemSpec = (opHi: number) => {
  if (opHi === 0xf990 || opHi === 0xf9b0) {
    return {
      width: (opHi === 0xf990 ? 1 : 2) as AccessByteWidth,
      isLoad: true,
      signExtended: true,
    };
  }
  const b = opHi & 0xffe0;
  const width: AccessByteWidth | null =
    b === 0xf8c0 ? 4 : b === 0xf8a0 ? 2 : b === 0xf880 ? 1 : null;
  return width === null
    ? null
    : { width, isLoad: (opHi & 0x0010) !== 0, signExtended: false };
};

const decodeThumb32Branch = (
  st: MicroSolverState,
  hw1: number,
  hw2: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): boolean => {
  if ((hw1 & 0xf800) !== 0xf000 || (hw2 & 0x8000) === 0) return false;
  if ((hw2 & 0xd000) === 0x9000) {
    const s = (hw1 >>> 10) & 1;
    const i1 = ~(s ^ ((hw2 >>> 13) & 1)) & 1;
    const i2 = ~(s ^ ((hw2 >>> 11) & 1)) & 1;
    const hi = (s << 24) | (i1 << 23) | (i2 << 22);
    const raw = hi | ((hw1 & 0x3ff) << 12) | ((hw2 & 0x7ff) << 1);
    const disp = Number(signExtend32(raw, 25));
    recordControlJump(st, disp > 0 ? loc.fileOff + 4 + disp : undefined);
    return true;
  }
  if ((hw2 & 0xc000) === 0xc000) {
    recordControlJump(st);
    return true;
  }
  if ((hw2 & 0xd000) !== 0x8000) return false;
  const cond = (hw1 >>> 6) & 0xf;
  if (cond >= 0xe) {
    if ((hw1 & 0xfff0) === 0xf7f0) recordControlJump(st);
    return true;
  }
  const jBits = (((hw1 >>> 10) & 1) << 20) | (((hw2 >>> 11) & 1) << 19);
  const loBits = (((hw2 >>> 13) & 1) << 18) | ((hw1 & 0x3f) << 12);
  const disp = Number(signExtend32(jBits | loBits | ((hw2 & 0x7ff) << 1), 21));
  const targetOff = loc.fileOff + 4 + disp;
  if (disp > 0) recordForwardCondExit(st, targetOff, "flags");
  else if (disp < 0 && targetOff >= st.ctx.scanOffset && cond <= 1) {
    recordBackwardCondBranch(st, {
      fileOff: loc.fileOff,
      pc: loc.pc,
      targetOffset: targetOff,
      branchWhenZero: cond === 0,
      condSource: "flags",
    });
  }
  return true;
};

const thumb32SetsFlags = (hw1: number, hw2: number): boolean =>
  ((hw1 & 0xfe00) === 0xea00 && (hw1 & 0x0010) !== 0) ||
  ((hw1 & 0xfc00) === 0xf000 && (hw2 & 0x8000) === 0 && (hw1 & 0x0010) !== 0) ||
  ((hw1 & 0xff80) === 0xfa00 &&
    (hw2 & 0xf000) === 0xf000 &&
    (hw1 & 0x0010) !== 0) ||
  ((hw1 & 0xfff0) === 0xf380 && (hw2 & 0xd000) === 0x8000) ||
  (hw1 === 0xeef1 && (hw2 & 0xff10) === 0xfa10);

const invalidateThumb32Fallback = (
  st: MicroSolverState,
  hw1: number,
  hw2: number,
): void => {
  if (thumb32SetsFlags(hw1, hw2)) st.flags = null;
  const rtHi = (hw2 >>> 12) & 0xf;
  if (((hw1 & 0xfe10) === 0xf810 || (hw1 & 0xfe50) === 0xe850) && rtHi < 0xf) {
    killReg(st, rtHi);
  }
  const dstGuess = (hw2 >>> 8) & 0xf;
  if (dstGuess < 0xf) killReg(st, dstGuess);
};

const decodeThumb32MiscCtrl = (
  st: MicroSolverState,
  hw1: number,
  hw2: number,
): boolean => {
  if (
    (hw2 & 0xf000) === 0xf000 &&
    ((hw1 & 0xff50) === 0xf810 || (hw1 & 0xff70) === 0xf910)
  ) {
    return true;
  }
  if (
    ((hw1 & 0xfff0) === 0xf850 && (hw2 & 0xf000) === 0xf000) ||
    ((hw1 & 0xfff0) === 0xe8d0 && (hw2 & 0xffe0) === 0xf000)
  ) {
    recordControlJump(st);
    return true;
  }
  if ((hw1 & 0xfe50) === 0xe810) {
    if ((hw2 & 0x8000) !== 0) recordControlJump(st);
    else {
      if ((hw1 & 0x0020) !== 0 && (hw1 & 0xf) < 0xf) killReg(st, hw1 & 0xf);
      killRegMask(st, hw2, 15);
    }
    return true;
  }
  return false;
};

const decodeThumb32ConstOrMem = (
  st: MicroSolverState,
  hw1: number,
  hw2: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  if (decodeThumb32MiscCtrl(st, hw1, hw2)) return;
  if ((hw1 & 0xff7f) === 0xf85f) {
    const rt = (hw2 >>> 12) & 0xf;
    if (rt === 0xf) {
      recordControlJump(st);
      return;
    }
    const imm12 = BigInt(hw2 & 0xfff);
    const w = readThumbPcLiteral(
      st.ctx,
      loc.pc,
      (hw1 & 0x0080) !== 0 ? imm12 : -imm12,
    );
    if (w !== null) setConstReg(st, rt, BigInt(w >>> 0));
    else killReg(st, rt);
    return;
  }
  if (
    ((hw1 & 0xfbf0) === 0xf240 || (hw1 & 0xfbf0) === 0xf2c0) &&
    (hw2 & 0x8000) === 0
  ) {
    const rd = (hw2 >>> 8) & 0xf;
    const imm16 = BigInt(
      (((hw1 & 0xf) << 12) |
        (((hw1 >>> 10) & 1) << 11) |
        (((hw2 >>> 12) & 7) << 8) |
        (hw2 & 0xff)) >>>
        0,
    );
    if ((hw1 & 0xfbf0) === 0xf240) {
      setConstReg(st, rd, imm16);
    } else {
      const low = getConstReg(st, rd);
      if (low !== undefined)
        setConstReg(st, rd, (imm16 << 16n) | (low & 0xffffn));
      else killReg(st, rd);
    }
    return;
  }
  const mem = thumb32MemSpec(hw1 & 0xfff0);
  if (mem !== null) {
    const rt = (hw2 >>> 12) & 0xf;
    if (mem.isLoad && rt === 0xf) {
      if (mem.width === 4) recordControlJump(st);
      return;
    }
    const base = getConstReg(st, hw1 & 0xf);
    if (base === undefined) {
      if (mem.isLoad) killReg(st, rt);
      return;
    }
    const addr = (base + BigInt(hw2 & 0xfff)) & 0xffff_ffffn;
    return emitMmioAccess(st, loc, { rt, addr, ...mem });
  }
  if (decodeThumb32Branch(st, hw1, hw2, loc)) return;
  invalidateThumb32Fallback(st, hw1, hw2);
};

const decodeThumb16Alu = (
  st: MicroSolverState,
  hw1: number,
  fileOff: number,
): boolean => {
  if ((hw1 & 0xf800) === 0x2000) {
    st.flags = null;
    setConstReg(st, (hw1 >>> 8) & 7, BigInt(hw1 & 0xff));
    return true;
  }
  if ((hw1 & 0xf800) === 0x3800 || (hw1 & 0xf800) === 0x3000) {
    const mag = BigInt(hw1 & 0xff);
    stepCounterReg(
      st,
      (hw1 >>> 8) & 7,
      (hw1 & 0xf800) === 0x3800 ? -mag : mag,
      { fileOff, setsFlags: true },
    );
    return true;
  }
  if ((hw1 & 0xfc00) !== 0x4000) return false;
  const rdn = hw1 & 7;
  const m = getConstReg(st, (hw1 >>> 3) & 7);
  const subOp = hw1 & 0xffc0;
  if (m !== undefined) {
    if (subOp === 0x4300) {
      applyBitOr(st, { dst: rdn, src: rdn, mask: m, setsFlags: true });
      return true;
    }
    if (subOp === 0x4380) {
      applyBitClear(st, { dst: rdn, src: rdn, clearMask: m, setsFlags: true });
      return true;
    }
    if (subOp === 0x4200 || subOp === 0x4000) {
      applyAndTest(st, {
        dst: subOp === 0x4200 ? null : rdn,
        src: rdn,
        keepMask: m,
        setsFlags: true,
      });
      return true;
    }
  }
  st.flags = null;
  if ((hw1 & 0xff00) !== 0x4200) killReg(st, rdn);
  return true;
};

const thumb16ImmMemSpec = (
  hw1: number,
): { readonly width: AccessByteWidth; readonly isLoad: boolean } | null => {
  const top = hw1 & 0xf800;
  const isLoad = (top & 0x0800) !== 0;
  if ((top & 0xf000) === 0x6000) return { width: 4, isLoad };
  if ((top & 0xf000) === 0x8000) return { width: 2, isLoad };
  if ((top & 0xf000) === 0x7000) return { width: 1, isLoad };
  return null;
};

const decodeThumb16SpecialOrPop = (
  st: MicroSolverState,
  hw1: number,
): boolean => {
  if (
    (hw1 & 0xff00) === 0x4700 ||
    (hw1 & 0xfe00) === 0xde00 ||
    (hw1 & 0xff00) === 0xbe00
  ) {
    recordControlJump(st);
    return true;
  }
  if ((hw1 & 0xfc00) === 0x4400) {
    if ((hw1 & 0xff00) === 0x4500) {
      st.flags = null;
      return true;
    }
    const rd = ((hw1 >>> 4) & 8) | (hw1 & 7);
    if (rd === 0xf) {
      recordControlJump(st);
    } else if ((hw1 & 0xff00) === 0x4600) {
      const rm = (hw1 >>> 3) & 0xf;
      const c = rm < 0xf ? getConstReg(st, rm) : undefined;
      if (c !== undefined) setConstReg(st, rd, c);
      else killReg(st, rd);
    } else {
      killReg(st, rd);
    }
    return true;
  }
  if ((hw1 & 0xfe00) === 0xbc00) {
    if ((hw1 & 0x0100) !== 0) recordControlJump(st);
    else killRegMask(st, hw1, 8);
    return true;
  }
  if ((hw1 & 0xf800) === 0xc800) {
    killReg(st, (hw1 >>> 8) & 7);
    killRegMask(st, hw1, 8);
    return true;
  }
  return false;
};

const decodeThumb16BranchOrMisc = (
  st: MicroSolverState,
  hw1: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  if (decodeThumb16SpecialOrPop(st, hw1)) return;
  if ((hw1 & 0xf800) === 0xe000) {
    const disp = Number(signExtend32((hw1 & 0x7ff) << 1, 12));
    const targetOff = loc.fileOff + 4 + disp;
    recordControlJump(st, targetOff > loc.fileOff + 2 ? targetOff : undefined);
    return;
  }
  if ((hw1 & 0xf500) === 0xb100) {
    const imm = (((hw1 >>> 9) & 1) << 6) | (((hw1 >>> 3) & 0x1f) << 1);
    recordForwardCondExit(st, loc.fileOff + 4 + imm, hw1 & 7);
    return;
  }
  if ((hw1 & 0xf000) === 0xd000) {
    const cond = (hw1 >>> 8) & 0xf;
    if (cond === 0xe || cond === 0xf) return;
    const disp = Number(signExtend32((hw1 & 0xff) << 1, 9));
    const targetOff = loc.fileOff + 4 + disp;
    if (targetOff > loc.fileOff + 2) {
      recordForwardCondExit(st, targetOff, "flags");
    } else if (
      targetOff <= loc.fileOff &&
      targetOff >= st.ctx.scanOffset &&
      (cond === 0 || cond === 1)
    ) {
      recordBackwardCondBranch(st, {
        fileOff: loc.fileOff,
        pc: loc.pc,
        targetOffset: targetOff,
        branchWhenZero: cond === 0,
        condSource: "flags",
      });
    }
    return;
  }
  if ((hw1 & 0xff00) === 0xbf00) return;
  if ((hw1 & 0xf800) === 0x2800) st.flags = null;
  else if ((hw1 & 0xe000) === 0x0000) {
    st.flags = null;
    killReg(st, hw1 & 7);
  } else if (
    ((hw1 & 0xf000) === 0x5000 && (hw1 & 0x0e00) >= 0x0600) ||
    (hw1 & 0xf700) === 0xb200
  ) {
    killReg(st, hw1 & 7);
  }
};

const decodeThumb16MemOrBranch = (
  st: MicroSolverState,
  hw1: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  if ((hw1 & 0xf800) === 0x4800) {
    const rt = (hw1 >>> 8) & 7;
    const w = readThumbPcLiteral(st.ctx, loc.pc, BigInt((hw1 & 0xff) * 4));
    if (w !== null) setConstReg(st, rt, BigInt(w >>> 0));
    else killReg(st, rt);
    return;
  }
  const mem = thumb16ImmMemSpec(hw1);
  if (mem !== null) {
    const rt = hw1 & 7;
    const base = getConstReg(st, (hw1 >>> 3) & 7);
    if (base === undefined) {
      if (mem.isLoad) killReg(st, rt);
      return;
    }
    const addr =
      (base + BigInt(((hw1 >>> 6) & 0x1f) * mem.width)) & 0xffff_ffffn;
    return emitMmioAccess(st, loc, { rt, addr, ...mem });
  }
  decodeThumb16BranchOrMisc(st, hw1, loc);
};

export function* decodeArmThumbStream(
  st: MicroSolverState,
): Generator<"step", number, void> {
  const reader = new BinaryReader(
    st.ctx.scanBytes,
    true,
    "firmware-register-bitfields",
  );
  let off = 0;
  let nextYield = 0x2000;
  let itRemaining = 0;
  while (off + 2 <= st.ctx.scanBytes.length) {
    if (off >= nextYield) {
      yield "step";
      nextYield = off + 0x2000;
    }
    const hw1 = reader.u16(off);
    const fileOff = st.ctx.scanOffset + off;
    if (st.joinOffsets.has(fileOff)) itRemaining = 0;
    enterInstructionOffset(st, fileOff);
    const top5 = hw1 & 0xf800;
    const is32 = top5 === 0xe800 || top5 === 0xf000 || top5 === 0xf800;
    if (is32 && off + 4 > st.ctx.scanBytes.length) break;
    if (itRemaining > 0) {
      itRemaining -= 1;
      resetControlFlowState(st);
      off += is32 ? 4 : 2;
      continue;
    }
    if (!is32 && (hw1 & 0xff00) === 0xbf00 && (hw1 & 0x0f) !== 0) {
      const m = hw1 & 0x0f;
      itRemaining =
        (m & 1) !== 0 ? 4 : (m & 2) !== 0 ? 3 : (m & 4) !== 0 ? 2 : 1;
      off += 2;
      continue;
    }
    const loc = { fileOff, pc: st.ctx.baseAddress + BigInt(fileOff) };
    if (is32) {
      const hw2 = reader.u16(off + 2);
      if (!decodeThumb32Bitwise(st, hw1, hw2)) {
        decodeThumb32ConstOrMem(st, hw1, hw2, loc);
      }
      off += 4;
    } else {
      if (!decodeThumb16Alu(st, hw1, fileOff)) {
        decodeThumb16MemOrBranch(st, hw1, loc);
      }
      off += 2;
    }
  }
  return off;
}
