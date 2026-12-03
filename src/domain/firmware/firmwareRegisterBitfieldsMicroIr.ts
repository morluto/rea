import { readUint16At, readUint32At } from "../binaryContainer.js";

/** Universal hardware Micro-IR emitted by every ISA frontend. */
export type HardwareMicroOp =
  | {
      readonly kind: "const_set";
      readonly offset: number;
      readonly pc: bigint;
      readonly dst: number;
      readonly value: number;
    }
  | {
      readonly kind: "mmio_load";
      readonly offset: number;
      readonly pc: bigint;
      readonly dst: number;
      readonly addr: bigint;
    }
  | {
      readonly kind: "bit_or";
      readonly offset: number;
      readonly pc: bigint;
      readonly dst: number;
      readonly src: number;
      readonly mask: number;
    }
  | {
      readonly kind: "bit_clear";
      readonly offset: number;
      readonly pc: bigint;
      readonly dst: number;
      readonly src: number;
      readonly clearMask: number;
    }
  | {
      readonly kind: "bit_test";
      readonly offset: number;
      readonly pc: bigint;
      readonly src: number;
      readonly mask: number;
    }
  | {
      readonly kind: "counter_step";
      readonly offset: number;
      readonly pc: bigint;
      readonly reg: number;
    }
  | {
      readonly kind: "mmio_store";
      readonly offset: number;
      readonly pc: bigint;
      readonly srcValReg: number;
      readonly addr: bigint;
    }
  | {
      readonly kind: "cond_branch_back";
      readonly offset: number;
      readonly pc: bigint;
      readonly targetOffset: number;
      readonly branchWhenZero: boolean;
    };

export interface RawDecodedBitfieldEvent {
  readonly kind:
    | "direct_constant_write"
    | "read_modify_write"
    | "status_poll_loop";
  readonly instructionOffset: number;
  readonly instructionAddress: bigint;
  readonly targetAddress: bigint;
  readonly writtenValue: number | null;
  readonly setMask: number | null;
  readonly clearedMask: number | null;
  readonly polledMask: number | null;
  readonly pollCondition: "wait_until_any_set" | "wait_until_all_clear" | null;
  readonly hasTimeoutGuard: boolean | null;
}

export interface FrontendScanContext {
  readonly scanBytes: Buffer;
  readonly literalBytes: Buffer;
  readonly scanOffset: number;
  readonly baseAddress: bigint;
}

export const signExtend32 = (val: number, bits: number): bigint => {
  const shift = 32 - bits;
  return BigInt((val << shift) >> shift);
};

export const readPoolWord = (
  ctx: FrontendScanContext,
  targetOff: number,
): number | null => {
  const rel = targetOff - ctx.scanOffset;
  if (rel >= 0 && rel + 4 <= ctx.scanBytes.length) {
    return readUint32At(ctx.scanBytes, rel, true);
  }
  const litRel = rel - ctx.scanBytes.length;
  if (litRel >= 0 && litRel + 4 <= ctx.literalBytes.length) {
    return readUint32At(ctx.literalBytes, litRel, true);
  }
  return null;
};

const expandThumbModifiedImm = (
  i: number,
  imm3: number,
  imm8: number,
): number => {
  const code = (i << 11) | (imm3 << 8) | imm8;
  const top = code >>> 8;
  if (top === 0) return imm8 >>> 0;
  if (top === 1) return ((imm8 << 16) | imm8) >>> 0;
  if (top === 2) return ((imm8 << 24) | (imm8 << 8)) >>> 0;
  if (top === 3) {
    return ((imm8 << 24) | (imm8 << 16) | (imm8 << 8) | imm8) >>> 0;
  }
  const rot = code >>> 7;
  const unrot = 0x80 | (imm8 & 0x7f);
  return ((unrot >>> rot) | (unrot << (32 - rot))) >>> 0;
};

interface ThumbState {
  readonly ctx: FrontendScanContext;
  readonly addrConsts: Map<number, bigint>;
  readonly ops: HardwareMicroOp[];
}

const decodeThumb32Bitwise = (
  st: ThumbState,
  hw1: number,
  hw2: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): boolean => {
  if ((hw2 & 0x8000) !== 0) return false;
  const rn = hw1 & 0xf;
  const rd = (hw2 >>> 8) & 0xf;
  const imm = expandThumbModifiedImm(
    (hw1 >>> 10) & 1,
    (hw2 >>> 12) & 7,
    hw2 & 0xff,
  );
  if ((hw1 & 0xfbe0) === 0xf040) {
    if (rn === 0xf) {
      st.addrConsts.set(rd, BigInt(imm));
      st.ops.push({
        kind: "const_set",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rd,
        value: imm,
      });
    } else {
      st.ops.push({
        kind: "bit_or",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rd,
        src: rn,
        mask: imm,
      });
    }
    return true;
  }
  if ((hw1 & 0xfbe0) === 0xf020) {
    st.ops.push({
      kind: "bit_clear",
      offset: loc.fileOff,
      pc: loc.pc,
      dst: rd,
      src: rn,
      clearMask: imm,
    });
    return true;
  }
  if ((hw1 & 0xfbe0) === 0xf000) {
    if (rd !== 0xf) {
      st.ops.push({
        kind: "bit_clear",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rd,
        src: rn,
        clearMask: ~imm >>> 0,
      });
    }
    if (rd === 0xf || (hw1 & 0x0010) !== 0) {
      st.ops.push({
        kind: "bit_test",
        offset: loc.fileOff,
        pc: loc.pc,
        src: rn,
        mask: imm,
      });
    }
    return true;
  }
  return false;
};

const decodeThumb32ConstOrMem = (
  st: ThumbState,
  hw1: number,
  hw2: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  if ((hw1 & 0xff7f) === 0xf85f) {
    const rt = (hw2 >>> 12) & 0xf;
    const imm12 = hw2 & 0xfff;
    const alignedPc = (loc.fileOff + 4) & ~3;
    const poolOff =
      (hw1 & 0x0080) !== 0 ? alignedPc + imm12 : alignedPc - imm12;
    const w = readPoolWord(st.ctx, poolOff);
    if (w !== null) {
      st.addrConsts.set(rt, BigInt(w >>> 0));
      st.ops.push({
        kind: "const_set",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rt,
        value: w >>> 0,
      });
    }
    return;
  }
  if (
    ((hw1 & 0xfbf0) === 0xf240 || (hw1 & 0xfbf0) === 0xf2c0) &&
    (hw2 & 0x8000) === 0
  ) {
    const rd = (hw2 >>> 8) & 0xf;
    const imm16 =
      (((hw1 & 0xf) << 12) |
        (((hw1 >>> 10) & 1) << 11) |
        (((hw2 >>> 12) & 7) << 8) |
        (hw2 & 0xff)) >>>
      0;
    const val =
      (hw1 & 0xfbf0) === 0xf2c0
        ? ((imm16 << 16) | Number((st.addrConsts.get(rd) ?? 0n) & 0xffffn)) >>>
          0
        : imm16;
    st.addrConsts.set(rd, BigInt(val));
    st.ops.push({
      kind: "const_set",
      offset: loc.fileOff,
      pc: loc.pc,
      dst: rd,
      value: val,
    });
    return;
  }
  if ((hw1 & 0xfff0) === 0xf8d0 || (hw1 & 0xfff0) === 0xf8c0) {
    const base = st.addrConsts.get(hw1 & 0xf);
    if (base === undefined) return;
    const rt = (hw2 >>> 12) & 0xf;
    const addr = (base + BigInt(hw2 & 0xfff)) & 0xffff_ffffn;
    if ((hw1 & 0xfff0) === 0xf8d0) {
      st.addrConsts.delete(rt);
      st.ops.push({
        kind: "mmio_load",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rt,
        addr,
      });
    } else {
      st.ops.push({
        kind: "mmio_store",
        offset: loc.fileOff,
        pc: loc.pc,
        srcValReg: rt,
        addr,
      });
    }
  }
};

const decodeThumb16Alu = (
  st: ThumbState,
  hw1: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): boolean => {
  if ((hw1 & 0xf800) === 0x2000) {
    const rd = (hw1 >>> 8) & 7;
    const v = hw1 & 0xff;
    st.addrConsts.set(rd, BigInt(v));
    st.ops.push({
      kind: "const_set",
      offset: loc.fileOff,
      pc: loc.pc,
      dst: rd,
      value: v,
    });
    return true;
  }
  if ((hw1 & 0xf800) === 0x3800 && (hw1 & 0xff) > 0) {
    st.ops.push({
      kind: "counter_step",
      offset: loc.fileOff,
      pc: loc.pc,
      reg: (hw1 >>> 8) & 7,
    });
    return true;
  }
  const m = st.addrConsts.get((hw1 >>> 3) & 7);
  if (m === undefined) return false;
  const rdn = hw1 & 7;
  const mask = Number(m) >>> 0;
  if ((hw1 & 0xffc0) === 0x4300) {
    st.ops.push({
      kind: "bit_or",
      offset: loc.fileOff,
      pc: loc.pc,
      dst: rdn,
      src: rdn,
      mask,
    });
    return true;
  }
  if ((hw1 & 0xffc0) === 0x4380) {
    st.ops.push({
      kind: "bit_clear",
      offset: loc.fileOff,
      pc: loc.pc,
      dst: rdn,
      src: rdn,
      clearMask: mask,
    });
    return true;
  }
  if ((hw1 & 0xffc0) === 0x4200) {
    st.ops.push({
      kind: "bit_test",
      offset: loc.fileOff,
      pc: loc.pc,
      src: rdn,
      mask,
    });
    return true;
  }
  return false;
};

const decodeThumb16MemOrBranch = (
  st: ThumbState,
  hw1: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  if ((hw1 & 0xf800) === 0x4800) {
    const rt = (hw1 >>> 8) & 7;
    const poolOff = ((loc.fileOff + 4) & ~3) + (hw1 & 0xff) * 4;
    const w = readPoolWord(st.ctx, poolOff);
    if (w !== null) {
      st.addrConsts.set(rt, BigInt(w >>> 0));
      st.ops.push({
        kind: "const_set",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rt,
        value: w >>> 0,
      });
    }
    return;
  }
  if ((hw1 & 0xf800) === 0x6800 || (hw1 & 0xf800) === 0x6000) {
    const base = st.addrConsts.get((hw1 >>> 3) & 7);
    if (base === undefined) return;
    const rt = hw1 & 7;
    const addr = (base + BigInt(((hw1 >>> 6) & 0x1f) * 4)) & 0xffff_ffffn;
    if ((hw1 & 0xf800) === 0x6800) {
      st.addrConsts.delete(rt);
      st.ops.push({
        kind: "mmio_load",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rt,
        addr,
      });
    } else {
      st.ops.push({
        kind: "mmio_store",
        offset: loc.fileOff,
        pc: loc.pc,
        srcValReg: rt,
        addr,
      });
    }
    return;
  }
  if ((hw1 & 0xfe00) === 0xd000) {
    const disp = Number(signExtend32((hw1 & 0xff) << 1, 9));
    const targetOff = loc.fileOff + 4 + disp;
    if (disp < 0 && targetOff >= st.ctx.scanOffset) {
      st.ops.push({
        kind: "cond_branch_back",
        offset: loc.fileOff,
        pc: loc.pc,
        targetOffset: targetOff,
        branchWhenZero: (hw1 & 0x0100) === 0,
      });
    }
  }
};

export const lowerArmThumbToMicroOps = (
  ctx: FrontendScanContext,
): HardwareMicroOp[] => {
  const st: ThumbState = { ctx, addrConsts: new Map(), ops: [] };
  let off = 0;
  while (off + 2 <= ctx.scanBytes.length) {
    const hw1 = readUint16At(ctx.scanBytes, off, true);
    const fileOff = ctx.scanOffset + off;
    const loc = { fileOff, pc: ctx.baseAddress + BigInt(fileOff) };
    const top5 = hw1 & 0xf800;
    if (top5 === 0xe800 || top5 === 0xf000 || top5 === 0xf800) {
      if (off + 4 > ctx.scanBytes.length) break;
      const hw2 = readUint16At(ctx.scanBytes, off + 2, true);
      if (!decodeThumb32Bitwise(st, hw1, hw2, loc)) {
        decodeThumb32ConstOrMem(st, hw1, hw2, loc);
      }
      off += 4;
    } else {
      if (!decodeThumb16Alu(st, hw1, loc)) {
        decodeThumb16MemOrBranch(st, hw1, loc);
      }
      off += 2;
    }
  }
  return st.ops;
};
