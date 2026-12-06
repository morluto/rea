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

const mipsMemSpec = (
  op: number,
): {
  readonly width: AccessByteWidth;
  readonly isLoad: boolean;
  readonly signExtended: boolean;
} | null => {
  if (op === 0x23 || op === 0x2b) {
    return { width: 4, isLoad: op === 0x23, signExtended: false };
  }
  if (op === 0x21 || op === 0x25 || op === 0x29) {
    return { width: 2, isLoad: op !== 0x29, signExtended: op === 0x21 };
  }
  if (op === 0x20 || op === 0x24 || op === 0x28) {
    return { width: 1, isLoad: op !== 0x28, signExtended: op === 0x20 };
  }
  return null;
};

const decodeMips32JumpOrRegAlu = (
  st: MicroSolverState,
  w: number,
  fileOff: number,
): boolean => {
  const op = w >>> 26;
  if (op === 0x02 || op === 0x03) {
    if (op === 0x03) killReg(st, 31);
    const pcAfterDelay =
      (st.ctx.baseAddress + BigInt(fileOff + 4)) & 0xffff_ffffn;
    const targetAddr =
      (pcAfterDelay & 0xf000_0000n) | (BigInt(w & 0x03ff_ffff) << 2n);
    const targetOffBig = targetAddr - st.ctx.baseAddress;
    st.mipsDelayBarrier =
      targetOffBig > BigInt(fileOff + 4) &&
      targetOffBig <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(targetOffBig)
        : "unknown";
    return true;
  }
  if (op !== 0x00) return false;
  const rd = (w >>> 11) & 0x1f;
  const funct = w & 0x3f;
  if (funct === 0x08 || funct === 0x09) {
    if (funct === 0x09) killReg(st, rd);
    st.mipsDelayBarrier = "unknown";
    return true;
  }
  if (funct === 0x0c || funct === 0x0d) {
    recordControlJump(st);
    return true;
  }
  const rs = (w >>> 21) & 0x1f;
  const rt = (w >>> 16) & 0x1f;
  const cRt = getConstReg(st, rt);
  if (funct === 0x25 && cRt !== undefined) {
    applyBitOr(st, { dst: rd, src: rs, mask: cRt, setsFlags: false });
    return true;
  }
  if (funct === 0x24 && cRt !== undefined) {
    applyAndTest(st, { dst: rd, src: rs, keepMask: cRt, setsFlags: false });
    return true;
  }
  if (w !== 0) killReg(st, rd);
  return true;
};

const decodeMips32Alu = (
  st: MicroSolverState,
  w: number,
  fileOff: number,
): boolean => {
  if (decodeMips32JumpOrRegAlu(st, w, fileOff)) return true;
  const op = w >>> 26;
  const rs = (w >>> 21) & 0x1f;
  const rt = (w >>> 16) & 0x1f;
  const imm16 = w & 0xffff;
  if (op === 0x0f) {
    setConstReg(st, rt, BigInt((imm16 << 16) >>> 0));
    return true;
  }
  if (op === 0x0d) {
    applyBitOr(st, {
      dst: rt,
      src: rs,
      mask: BigInt(imm16),
      setsFlags: false,
    });
    return true;
  }
  if (op === 0x0c) {
    applyAndTest(st, {
      dst: rt,
      src: rs,
      keepMask: BigInt(imm16),
      setsFlags: false,
    });
    return true;
  }
  if (op === 0x08 || op === 0x09) {
    const simm = signExtend32(imm16, 16);
    if (rt === rs && simm < 0n) {
      stepCounterReg(st, rt, simm, { fileOff, setsFlags: false });
      return true;
    }
    const cRs = getConstReg(st, rs);
    if (cRs !== undefined) setConstReg(st, rt, cRs + simm);
    else killReg(st, rt);
    return true;
  }
  return false;
};

const emitMipsZeroCompareBranch = (
  st: MicroSolverState,
  spec: {
    readonly op: number;
    readonly condReg: number;
    readonly disp: number;
    readonly targetOff: number;
    readonly loc: { readonly fileOff: number; readonly pc: bigint };
  },
): void => {
  if (spec.disp > 0) {
    recordForwardCondExit(st, spec.targetOff, spec.condReg);
  } else if (spec.disp < 0 && spec.targetOff >= st.ctx.scanOffset) {
    recordBackwardCondBranch(st, {
      fileOff: spec.loc.fileOff,
      pc: spec.loc.pc,
      targetOffset: spec.targetOff,
      branchWhenZero: spec.op === 0x04,
      condSource: spec.condReg,
    });
  }
};

const decodeMips32Branch = (
  st: MicroSolverState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): boolean => {
  const op = w >>> 26;
  if (op !== 0x01 && (op < 0x04 || op > 0x07)) return false;
  const rs = (w >>> 21) & 0x1f;
  const rt = (w >>> 16) & 0x1f;
  const disp = Number(signExtend32((w & 0xffff) << 2, 18));
  const targetOff = loc.fileOff + 4 + disp;
  if (op === 0x01 && (rt & 0x1e) === 0x10) killReg(st, 31);
  if (rs === rt && (op === 0x04 || op === 0x05)) {
    if (op === 0x04) {
      st.mipsDelayBarrier = targetOff > loc.fileOff + 4 ? targetOff : "unknown";
    }
    return true;
  }
  if (targetOff > loc.fileOff + 4) st.joinOffsets.add(targetOff);
  if ((op === 0x04 || op === 0x05) && (rs === 0 || rt === 0)) {
    emitMipsZeroCompareBranch(st, {
      op,
      condReg: rt === 0 ? rs : rt,
      disp,
      targetOff,
      loc,
    });
  }
  return true;
};

const decodeMips32Word = (
  st: MicroSolverState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  if (decodeMips32Alu(st, w, loc.fileOff)) return;
  const op = w >>> 26;
  const rs = (w >>> 21) & 0x1f;
  const rt = (w >>> 16) & 0x1f;
  const imm16 = w & 0xffff;
  const mem = mipsMemSpec(op);
  if (mem !== null) {
    const cRs = getConstReg(st, rs);
    if (cRs === undefined) {
      if (mem.isLoad) killReg(st, rt);
      return;
    }
    const addr = (cRs + signExtend32(imm16, 16)) & 0xffff_ffffn;
    if (mem.isLoad) {
      recordMmioLoad(st, {
        fileOff: loc.fileOff,
        dst: rt,
        addr,
        accessBytes: mem.width,
        signExtended: mem.signExtended,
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
  if (decodeMips32Branch(st, w, loc)) return;
  if (op >= 0x0a && op <= 0x0e) killReg(st, rt);
};

export function* decodeMips32Stream(
  st: MicroSolverState,
): Generator<"step", number, void> {
  const reader = new BinaryReader(
    st.ctx.scanBytes,
    true,
    "firmware-register-bitfields",
  );
  let off = 0;
  let nextYield = 0x2000;
  for (; off + 4 <= st.ctx.scanBytes.length; off += 4) {
    if (off >= nextYield) {
      yield "step";
      nextYield = off + 0x2000;
    }
    const fileOff = st.ctx.scanOffset + off;
    const pendingJump = st.mipsDelayBarrier;
    st.mipsDelayBarrier = null;
    enterInstructionOffset(st, fileOff);
    decodeMips32Word(st, reader.u32(off), {
      fileOff,
      pc: st.ctx.baseAddress + BigInt(fileOff),
    });
    if (pendingJump !== null) {
      recordControlJump(
        st,
        typeof pendingJump === "number" ? pendingJump : undefined,
      );
    }
  }
  return off;
}
