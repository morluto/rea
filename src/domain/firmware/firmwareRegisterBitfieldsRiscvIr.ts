import { readUint16At, readUint32At } from "../binaryContainer.js";
import {
  signExtend32,
  type FrontendScanContext,
  type HardwareMicroOp,
} from "./firmwareRegisterBitfieldsMicroIr.js";

interface RiscvState {
  readonly ctx: FrontendScanContext;
  readonly consts: Map<number, bigint>;
  readonly ops: HardwareMicroOp[];
}

const decodeRiscvImmAlu = (
  st: RiscvState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  const rd = (w >>> 7) & 0x1f;
  const funct3 = (w >>> 12) & 7;
  const rs1 = (w >>> 15) & 0x1f;
  const simm12 = Number(signExtend32(w >>> 20, 12));
  const uimm12 = simm12 >>> 0;
  const c1 = st.consts.get(rs1);
  if (funct3 === 0) {
    if (rd === rs1 && simm12 === -1) {
      st.ops.push({
        kind: "counter_step",
        offset: loc.fileOff,
        pc: loc.pc,
        reg: rd,
      });
    } else if (c1 !== undefined) {
      const val = (Number(c1) + simm12) >>> 0;
      st.consts.set(rd, BigInt(val));
      st.ops.push({
        kind: "const_set",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rd,
        value: val,
      });
    }
  } else if (funct3 === 6) {
    if (c1 !== undefined) {
      const val = (Number(c1) | uimm12) >>> 0;
      st.consts.set(rd, BigInt(val));
      st.ops.push({
        kind: "const_set",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rd,
        value: val,
      });
    } else {
      st.ops.push({
        kind: "bit_or",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rd,
        src: rs1,
        mask: uimm12,
      });
    }
  } else if (funct3 === 7) {
    st.ops.push({
      kind: "bit_clear",
      offset: loc.fileOff,
      pc: loc.pc,
      dst: rd,
      src: rs1,
      clearMask: ~uimm12 >>> 0,
    });
    st.ops.push({
      kind: "bit_test",
      offset: loc.fileOff,
      pc: loc.pc,
      src: rs1,
      mask: uimm12,
    });
  }
};

const decodeRiscvRegOrMem = (
  st: RiscvState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  const opcode = w & 0x7f;
  const rd = (w >>> 7) & 0x1f;
  const funct3 = (w >>> 12) & 7;
  const rs1 = (w >>> 15) & 0x1f;
  const rs2 = (w >>> 20) & 0x1f;
  if (opcode === 0x33 && rd !== 0) {
    const c2 = st.consts.get(rs2);
    if (c2 === undefined) return;
    const m = Number(c2) >>> 0;
    if (funct3 === 6) {
      st.ops.push({
        kind: "bit_or",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rd,
        src: rs1,
        mask: m,
      });
    } else if (funct3 === 7) {
      st.ops.push({
        kind: "bit_clear",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rd,
        src: rs1,
        clearMask: ~m >>> 0,
      });
      st.ops.push({
        kind: "bit_test",
        offset: loc.fileOff,
        pc: loc.pc,
        src: rs1,
        mask: m,
      });
    }
    return;
  }
  const c1 = st.consts.get(rs1);
  if (opcode === 0x03 && c1 !== undefined) {
    const addr = (c1 + signExtend32(w >>> 20, 12)) & 0xffff_ffffn;
    if (rd !== 0) st.consts.delete(rd);
    st.ops.push({
      kind: "mmio_load",
      offset: loc.fileOff,
      pc: loc.pc,
      dst: rd,
      addr,
    });
  } else if (opcode === 0x23 && c1 !== undefined) {
    const disp = signExtend32(((w >>> 25) << 5) | rd, 12);
    const addr = (c1 + disp) & 0xffff_ffffn;
    st.ops.push({
      kind: "mmio_store",
      offset: loc.fileOff,
      pc: loc.pc,
      srcValReg: rs2,
      addr,
    });
  } else if (opcode === 0x63 && (funct3 === 0 || funct3 === 1) && rs2 === 0) {
    const raw =
      (((w >>> 31) & 1) << 12) |
      (((w >>> 7) & 1) << 11) |
      (((w >>> 25) & 0x3f) << 5) |
      (((w >>> 8) & 0xf) << 1);
    const disp = Number(signExtend32(raw, 13));
    const targetOff = loc.fileOff + disp;
    if (disp < 0 && targetOff >= st.ctx.scanOffset) {
      st.ops.push({
        kind: "cond_branch_back",
        offset: loc.fileOff,
        pc: loc.pc,
        targetOffset: targetOff,
        branchWhenZero: funct3 === 0,
      });
    }
  }
};

export const lowerRiscvToMicroOps = (
  ctx: FrontendScanContext,
): HardwareMicroOp[] => {
  const st: RiscvState = { ctx, consts: new Map([[0, 0n]]), ops: [] };
  let off = 0;
  while (off + 2 <= ctx.scanBytes.length) {
    const hw = readUint16At(ctx.scanBytes, off, true);
    if ((hw & 3) !== 3) {
      off += 2;
      continue;
    }
    if (off + 4 > ctx.scanBytes.length) break;
    const w = readUint32At(ctx.scanBytes, off, true);
    const fileOff = ctx.scanOffset + off;
    const loc = { fileOff, pc: ctx.baseAddress + BigInt(fileOff) };
    const opcode = w & 0x7f;
    const rd = (w >>> 7) & 0x1f;
    if (opcode === 0x37 && rd !== 0) {
      const upper = (w & 0xffff_f000) >>> 0;
      st.consts.set(rd, BigInt(upper));
      st.ops.push({
        kind: "const_set",
        offset: fileOff,
        pc: loc.pc,
        dst: rd,
        value: upper,
      });
    } else if (opcode === 0x13 && rd !== 0) {
      decodeRiscvImmAlu(st, w, loc);
    } else {
      decodeRiscvRegOrMem(st, w, loc);
    }
    off += 4;
  }
  return st.ops;
};
