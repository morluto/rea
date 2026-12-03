import { BinaryReader } from "../binaryContainer.js";
import type { BitfieldArchitecture } from "./firmwareRegisterBitfields.js";
import {
  applyAndTest,
  applyBitClear,
  applyBitOr,
  createMicroSolverState,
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
  type RawDecodedBitfieldEvent,
} from "./firmwareRegisterBitfieldsMicroIr.js";
import { decodeRiscvStream } from "./firmwareRegisterBitfieldsRiscvIr.js";
import { decodeArmThumbStream } from "./firmwareRegisterBitfieldsThumbIr.js";

const isPlausibleMmioAddr = (
  arch: BitfieldArchitecture,
  addr: bigint,
): boolean => {
  if (arch === "mips32le") {
    return addr >= 0xb000_0000n && addr <= 0xbfff_ffffn;
  }
  if (arch === "riscv32" || arch === "riscv64") {
    return (
      (addr >= 0x0200_0000n && addr < 0x2000_0000n) ||
      (addr >= 0x4000_0000n && addr < 0x8000_0000n)
    );
  }
  return (
    (addr >= 0x4000_0000n && addr <= 0x5fff_ffffn) ||
    (addr >= 0xe000_0000n && addr <= 0xe00f_ffffn) ||
    (addr >= 0xd000_0000n && addr <= 0xd000_ffffn)
  );
};

const mipsMemSpec = (
  op: number,
): { readonly width: AccessByteWidth; readonly isLoad: boolean } | null => {
  if (op === 0x23 || op === 0x2b) return { width: 4, isLoad: op === 0x23 };
  if (op === 0x21 || op === 0x25 || op === 0x29) {
    return { width: 2, isLoad: op !== 0x29 };
  }
  if (op === 0x20 || op === 0x24 || op === 0x28) {
    return { width: 1, isLoad: op !== 0x28 };
  }
  return null;
};

const decodeMips32Alu = (
  st: MicroSolverState,
  w: number,
  fileOff: number,
): boolean => {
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
  if (op === 0x00) {
    const rd = (w >>> 11) & 0x1f;
    const funct = w & 0x3f;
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
  }
  return false;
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
  if ((op === 0x04 || op === 0x05) && (rs === 0 || rt === 0)) {
    const condReg = rt === 0 ? rs : rt;
    const disp = Number(signExtend32(imm16 << 2, 18));
    const targetOff = loc.fileOff + 4 + disp;
    if (disp > 0) {
      recordForwardCondExit(st, targetOff, condReg);
    } else if (disp < 0 && targetOff >= st.ctx.scanOffset) {
      recordBackwardCondBranch(st, {
        fileOff: loc.fileOff,
        pc: loc.pc,
        targetOffset: targetOff,
        branchWhenZero: op === 0x04,
        condSource: condReg,
      });
    }
    return;
  }
  if (op >= 0x0a && op <= 0x0e) killReg(st, rt);
};

const rotateArmImm = (w: number): bigint => {
  const rot = ((w >>> 8) & 0xf) * 2;
  const imm8 = w & 0xff;
  const v = rot === 0 ? imm8 : ((imm8 >>> rot) | (imm8 << (32 - rot))) >>> 0;
  return BigInt(v >>> 0);
};

const decodeArmA32BranchOrMov16 = (
  st: MicroSolverState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): boolean => {
  const cond = w >>> 28;
  if (cond === 0xf) return true;
  if ((w & 0x0f00_0000) === 0x0a00_0000) {
    if (cond === 0xe) {
      st.flags = null;
      return true;
    }
    const disp = Number(signExtend32((w & 0x00ff_ffff) << 2, 26));
    const targetOff = loc.fileOff + 8 + disp;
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
  }
  const rd = (w >>> 12) & 0xf;
  if ((w & 0x0ff0_0000) === 0x0300_0000 || (w & 0x0ff0_0000) === 0x0340_0000) {
    const imm16 = BigInt((((w >>> 16) & 0xf) << 12) | (w & 0xfff));
    if ((w & 0x0ff0_0000) === 0x0300_0000) {
      setConstReg(st, rd, imm16);
    } else {
      const low = getConstReg(st, rd);
      if (low !== undefined)
        setConstReg(st, rd, (imm16 << 16n) | (low & 0xffffn));
      else killReg(st, rd);
    }
    return true;
  }
  return false;
};

const decodeArmA32DataImm = (
  st: MicroSolverState,
  w: number,
  fileOff: number,
): boolean => {
  if ((w & 0x0c00_0000) !== 0x0000_0000 || (w & 0x0200_0000) === 0) {
    return false;
  }
  const rn = (w >>> 16) & 0xf;
  const rd = (w >>> 12) & 0xf;
  const setsFlags = (w & 0x0010_0000) !== 0;
  const opc = (w >>> 21) & 0xf;
  const imm = rotateArmImm(w);
  if (opc === 0xd || opc === 0xf) {
    if (setsFlags) st.flags = null;
    setConstReg(st, rd, opc === 0xd ? imm : ~imm & 0xffff_ffffn);
    return true;
  }
  if (opc === 0xc) {
    applyBitOr(st, { dst: rd, src: rn, mask: imm, setsFlags });
    return true;
  }
  if (opc === 0xe) {
    applyBitClear(st, { dst: rd, src: rn, clearMask: imm, setsFlags });
    return true;
  }
  if (opc === 0x8) {
    applyAndTest(st, { dst: null, src: rn, keepMask: imm, setsFlags: true });
    return true;
  }
  if (opc === 0x0) {
    applyAndTest(st, { dst: rd, src: rn, keepMask: imm, setsFlags });
    return true;
  }
  if (opc === 0x2 && rd === rn && imm > 0n) {
    stepCounterReg(st, rd, -imm, { fileOff, setsFlags });
    return true;
  }
  if (setsFlags) st.flags = null;
  if (opc !== 0xa && opc !== 0xb && opc !== 0x9) killReg(st, rd);
  return true;
};

const emitArmA32MemOp = (
  st: MicroSolverState,
  spec: {
    readonly rn: number;
    readonly rd: number;
    readonly disp: bigint;
    readonly width: AccessByteWidth;
    readonly isLoad: boolean;
    readonly preIndexed: boolean;
    readonly writeBack: boolean;
    readonly loc: { readonly fileOff: number; readonly pc: bigint };
  },
): void => {
  const base = spec.rn === 0xf ? undefined : getConstReg(st, spec.rn);
  if (base === undefined) {
    if (spec.writeBack && spec.rn < 0xf) killReg(st, spec.rn);
    if (spec.isLoad && spec.rd < 0xf) killReg(st, spec.rd);
    return;
  }
  const wbAddr = (base + spec.disp) & 0xffff_ffffn;
  const addr = spec.preIndexed ? wbAddr : base;
  if (spec.isLoad) {
    recordMmioLoad(st, {
      fileOff: spec.loc.fileOff,
      dst: spec.rd,
      addr,
      accessBytes: spec.width,
    });
    if (spec.writeBack && spec.rd !== spec.rn) {
      setConstReg(st, spec.rn, wbAddr);
    }
  } else {
    recordMmioStore(st, {
      fileOff: spec.loc.fileOff,
      pc: spec.loc.pc,
      srcValReg: spec.rd,
      addr,
      accessBytes: spec.width,
    });
    if (spec.writeBack) {
      setConstReg(st, spec.rn, wbAddr);
    }
  }
};

const decodeArmA32Word = (
  st: MicroSolverState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  if (decodeArmA32BranchOrMov16(st, w, loc)) return;
  if (decodeArmA32DataImm(st, w, loc.fileOff)) return;
  const rn = (w >>> 16) & 0xf;
  const rd = (w >>> 12) & 0xf;
  const u = (w & 0x0080_0000) !== 0;
  const preIndexed = (w & 0x0100_0000) !== 0;
  const writeBack = !preIndexed || (w & 0x0020_0000) !== 0;
  if ((w & 0x0f7f_0000) === 0x051f_0000) {
    const imm12 = w & 0xfff;
    const loaded = readPoolWord(
      st.ctx,
      u ? loc.fileOff + 8 + imm12 : loc.fileOff + 8 - imm12,
    );
    if (loaded !== null) setConstReg(st, rd, BigInt(loaded >>> 0));
    else killReg(st, rd);
    return;
  }
  if ((w & 0x0c00_0000) === 0x0400_0000 && (w & 0x0200_0000) === 0) {
    const imm12 = BigInt(w & 0xfff);
    emitArmA32MemOp(st, {
      rn,
      rd,
      disp: u ? imm12 : -imm12,
      width: (w & 0x0040_0000) !== 0 ? 1 : 4,
      isLoad: (w & 0x0010_0000) !== 0,
      preIndexed,
      writeBack,
      loc,
    });
    return;
  }
  if ((w & 0x0e40_0090) === 0x0040_0090 && (w & 0x0000_0060) === 0x0000_0020) {
    const imm8 = BigInt((((w >>> 8) & 0xf) << 4) | (w & 0xf));
    emitArmA32MemOp(st, {
      rn,
      rd,
      disp: u ? imm8 : -imm8,
      width: 2,
      isLoad: (w & 0x0010_0000) !== 0,
      preIndexed,
      writeBack,
      loc,
    });
    return;
  }
  if (rd < 0xf) killReg(st, rd);
};

function* decodeArmA32OrMipsStream(
  arch: "arm-a32" | "mips32le",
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
    const w = reader.u32(off);
    const fileOff = st.ctx.scanOffset + off;
    const loc = { fileOff, pc: st.ctx.baseAddress + BigInt(fileOff) };
    if (arch === "mips32le") decodeMips32Word(st, w, loc);
    else decodeArmA32Word(st, w, loc);
  }
  return off;
}

export interface DecodedBitfieldStream {
  readonly events: readonly RawDecodedBitfieldEvent[];
  readonly consumedBytes: number;
}

/** Cooperative single-owner Micro-IR stream solver across all 5 CPU architectures. */
export function* decodeHardwareBitfieldEventsSteps(options: {
  readonly architecture: BitfieldArchitecture;
  readonly scanBytes: Buffer;
  readonly literalBytes: Buffer;
  readonly scanOffset: number;
  readonly baseAddress: bigint;
  readonly hasExplicitSvdAddress: (addr: bigint) => boolean;
}): Generator<"step", DecodedBitfieldStream, void> {
  const ctx: FrontendScanContext = {
    scanBytes: options.scanBytes,
    literalBytes: options.literalBytes,
    scanOffset: options.scanOffset,
    baseAddress: options.baseAddress,
  };
  const st = createMicroSolverState({
    ctx,
    hasZeroReg:
      options.architecture === "riscv32" ||
      options.architecture === "riscv64" ||
      options.architecture === "mips32le",
    is64Bit: options.architecture === "riscv64",
    isTargetMmio: (addr) =>
      options.hasExplicitSvdAddress(addr) ||
      isPlausibleMmioAddr(options.architecture, addr),
  });

  const consumedBytes =
    options.architecture === "arm-thumb"
      ? yield* decodeArmThumbStream(st)
      : options.architecture === "riscv32" || options.architecture === "riscv64"
        ? yield* decodeRiscvStream(st)
        : yield* decodeArmA32OrMipsStream(options.architecture, st);

  return { events: st.events, consumedBytes };
}
