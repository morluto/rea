import { BinaryReader } from "../binaryContainer.js";
import {
  applyAndTest,
  applyBitClear,
  applyBitOr,
  getConstReg,
  killReg,
  readPoolWord,
  recordBackwardCondBranch,
  recordForwardCondExit,
  recordMmioLoad,
  recordMmioStore,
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
  const alignedPc = (pc + 4n) & ~3n;
  const fileOffBig = alignedPc + signedDisp - ctx.baseAddress;
  if (fileOffBig < 0n || fileOffBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return readPoolWord(ctx, Number(fileOffBig));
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
  if (top === 3) {
    return BigInt(((imm8 << 24) | (imm8 << 16) | (imm8 << 8) | imm8) >>> 0);
  }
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

const thumb32MemWidth = (opHi: number): AccessByteWidth | null => {
  if (opHi === 0xf8d0 || opHi === 0xf8c0) return 4;
  if (opHi === 0xf8b0 || opHi === 0xf8a0) return 2;
  if (opHi === 0xf890 || opHi === 0xf880) return 1;
  return null;
};

const decodeThumb32Branch = (
  st: MicroSolverState,
  hw1: number,
  hw2: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): boolean => {
  if ((hw1 & 0xf800) !== 0xf000 || (hw2 & 0xd000) !== 0x8000) return false;
  const cond = (hw1 >>> 6) & 0xf;
  if (cond === 0xe || cond === 0xf) return true;
  const raw =
    (((hw1 >>> 10) & 1) << 20) |
    (((hw2 >>> 11) & 1) << 19) |
    (((hw2 >>> 13) & 1) << 18) |
    ((hw1 & 0x3f) << 12) |
    ((hw2 & 0x7ff) << 1);
  const disp = Number(signExtend32(raw, 21));
  const targetOff = loc.fileOff + 4 + disp;
  if (disp > 0) {
    recordForwardCondExit(st, targetOff, "flags");
  } else if (
    disp < 0 &&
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
  return true;
};

const decodeThumb32ConstOrMem = (
  st: MicroSolverState,
  hw1: number,
  hw2: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  if ((hw1 & 0xff7f) === 0xf85f) {
    const rt = (hw2 >>> 12) & 0xf;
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
  const width = thumb32MemWidth(hw1 & 0xfff0);
  if (width !== null) {
    const rt = (hw2 >>> 12) & 0xf;
    const isLoad = (hw1 & 0x0010) !== 0;
    const base = getConstReg(st, hw1 & 0xf);
    if (base === undefined) {
      if (isLoad) killReg(st, rt);
      return;
    }
    const addr = (base + BigInt(hw2 & 0xfff)) & 0xffff_ffffn;
    if (isLoad) {
      recordMmioLoad(st, {
        fileOff: loc.fileOff,
        dst: rt,
        addr,
        accessBytes: width,
      });
    } else {
      recordMmioStore(st, {
        fileOff: loc.fileOff,
        pc: loc.pc,
        srcValReg: rt,
        addr,
        accessBytes: width,
      });
    }
    return;
  }
  if (decodeThumb32Branch(st, hw1, hw2, loc)) return;
  const dstGuess = (hw2 >>> 8) & 0xf;
  if (dstGuess < 0xf) killReg(st, dstGuess);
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
  if ((hw1 & 0xffc0) === 0x4300 && m !== undefined) {
    applyBitOr(st, { dst: rdn, src: rdn, mask: m, setsFlags: true });
    return true;
  }
  if ((hw1 & 0xffc0) === 0x4380 && m !== undefined) {
    applyBitClear(st, { dst: rdn, src: rdn, clearMask: m, setsFlags: true });
    return true;
  }
  if ((hw1 & 0xffc0) === 0x4200 && m !== undefined) {
    applyAndTest(st, { dst: null, src: rdn, keepMask: m, setsFlags: true });
    return true;
  }
  if ((hw1 & 0xffc0) === 0x4000 && m !== undefined) {
    applyAndTest(st, { dst: rdn, src: rdn, keepMask: m, setsFlags: true });
    return true;
  }
  st.flags = null;
  if ((hw1 & 0xff00) !== 0x4200) killReg(st, rdn);
  return true;
};

const thumb16ImmMemSpec = (
  hw1: number,
): { readonly width: AccessByteWidth; readonly isLoad: boolean } | null => {
  const top = hw1 & 0xf800;
  if (top === 0x6800 || top === 0x6000)
    return { width: 4, isLoad: top === 0x6800 };
  if (top === 0x8800 || top === 0x8000)
    return { width: 2, isLoad: top === 0x8800 };
  if (top === 0x7800 || top === 0x7000)
    return { width: 1, isLoad: top === 0x7800 };
  return null;
};

const decodeThumb16BranchOrMisc = (
  st: MicroSolverState,
  hw1: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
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
    if (disp > 0) {
      recordForwardCondExit(st, targetOff, "flags");
    } else if (
      disp < 0 &&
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
  if (hw1 === 0xbf00) return;
  if ((hw1 & 0xf800) === 0xe000 || (hw1 & 0xf800) === 0x2800) {
    st.flags = null;
  } else if ((hw1 & 0xe000) === 0x0000) {
    st.flags = null;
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
    if (mem.isLoad) {
      recordMmioLoad(st, {
        fileOff: loc.fileOff,
        dst: rt,
        addr,
        accessBytes: mem.width,
      });
    } else {
      recordMmioStore(st, {
        fileOff: loc.fileOff,
        pc: loc.pc,
        srcValReg: rt,
        addr,
        accessBytes: mem.width,
      });
    }
    return;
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
  while (off + 2 <= st.ctx.scanBytes.length) {
    if (off >= nextYield) {
      yield "step";
      nextYield = off + 0x2000;
    }
    const hw1 = reader.u16(off);
    const fileOff = st.ctx.scanOffset + off;
    const loc = { fileOff, pc: st.ctx.baseAddress + BigInt(fileOff) };
    const top5 = hw1 & 0xf800;
    if (top5 === 0xe800 || top5 === 0xf000 || top5 === 0xf800) {
      if (off + 4 > st.ctx.scanBytes.length) break;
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
