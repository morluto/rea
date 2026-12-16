import { BinaryReader } from "../binaryContainer.js";
import type { BitfieldArchitecture } from "./firmwareRegisterBitfields.js";
import {
  isPlausibleMmioAddr,
  readPoolWord,
} from "./firmwareRegisterBitfieldsArmShared.js";
import {
  applyAndTest,
  applyBitClear,
  applyBitOr,
  createMicroSolverState,
  enterInstructionOffset,
  getConstReg,
  killReg,
  recordBackwardCondBranch,
  recordControlJump,
  recordForwardCondExit,
  recordMmioLoad,
  recordMmioStore,
  resetControlFlowState,
  setConstReg,
  signExtend32,
  stepCounterReg,
  type AccessByteWidth,
  type FrontendScanContext,
  type MicroSolverState,
  type RawDecodedBitfieldEvent,
} from "./firmwareRegisterBitfieldsMicroIr.js";
import { decodeMips32Stream } from "./firmwareRegisterBitfieldsMipsIr.js";
import { decodeRiscvStream } from "./firmwareRegisterBitfieldsRiscvIr.js";
import { decodeArmThumbStream } from "./firmwareRegisterBitfieldsThumbIr.js";

const rotateArmImm = (w: number): bigint => {
  const rot = ((w >>> 8) & 0xf) * 2;
  const imm8 = w & 0xff;
  const v = rot === 0 ? imm8 : ((imm8 >>> rot) | (imm8 << (32 - rot))) >>> 0;
  return BigInt(v >>> 0);
};

const decodeArmA32BranchWord = (
  st: MicroSolverState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): boolean => {
  const cond = w >>> 28;
  if (cond === 0xf) {
    if ((w & 0xfe00_0000) === 0xfa00_0000) recordControlJump(st);
    return true;
  }
  if ((w & 0x0e00_0000) !== 0x0a00_0000) return false;
  const isLink = (w & 0x0100_0000) !== 0;
  const disp = Number(signExtend32((w & 0x00ff_ffff) << 2, 26));
  const targetOff = loc.fileOff + 8 + disp;
  const forwardTarget = targetOff > loc.fileOff + 4 ? targetOff : undefined;
  if (cond === 0xe) {
    recordControlJump(st, isLink ? undefined : forwardTarget);
    return true;
  }
  if (isLink) {
    resetControlFlowState(st);
  } else if (forwardTarget !== undefined) {
    recordForwardCondExit(st, forwardTarget, "flags");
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
  return true;
};

const isArmA32IndirectCtrl = (w: number): boolean =>
  (w & 0x0fff_ffd0) === 0x012f_ff10 ||
  (w & 0x0f00_0000) === 0x0f00_0000 ||
  (w & 0x0ff0_00f0) === 0x07f0_00f0 ||
  (w & 0x0ff0_00f0) === 0x0120_0070;

const decodeArmA32CtrlOrLdm = (
  st: MicroSolverState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): boolean => {
  if (decodeArmA32BranchWord(st, w, loc)) return true;
  const cond = w >>> 28;
  if (isArmA32IndirectCtrl(w)) {
    if (cond === 0xe) recordControlJump(st);
    else resetControlFlowState(st);
    return true;
  }
  if ((w & 0x0e10_0000) !== 0x0810_0000) return false;
  if ((w & 0x8000) !== 0) {
    if (cond === 0xe) recordControlJump(st);
    else resetControlFlowState(st);
    return true;
  }
  const rn = (w >>> 16) & 0xf;
  if ((w & 0x0020_0000) !== 0 && rn < 0xf) killReg(st, rn);
  for (let r = 0; r < 15; r += 1) {
    if ((w & (1 << r)) !== 0) killReg(st, r);
  }
  return true;
};

const invalidatePredicatedArmA32Extra = (
  st: MicroSolverState,
  w: number,
  writeBack: boolean,
): void => {
  const rn = (w >>> 16) & 0xf;
  const rd = (w >>> 12) & 0xf;
  if ((w & 0x0000_0060) === 0) {
    if ((w & 0x0010_0000) !== 0) st.flags = null;
    if (rn < 0xf) killReg(st, rn);
    if (rd < 0xf) killReg(st, rd);
    return;
  }
  if (writeBack && rn < 0xf) killReg(st, rn);
  const isLoad = (w & 0x0010_0000) !== 0 || (w & 0x0000_0060) === 0x0000_0040;
  if (!isLoad) return;
  if (rd === 0xf) {
    resetControlFlowState(st);
    return;
  }
  killReg(st, rd);
  if ((w & 0x0010_0060) === 0x0000_0040 && rd + 1 < 0xf) {
    killReg(st, rd + 1);
  }
};

const invalidateArmA32RegAlu = (
  st: MicroSolverState,
  w: number,
  onPcWrite: (st: MicroSolverState) => void,
): void => {
  const rd = (w >>> 12) & 0xf;
  const setsFlags = (w & 0x0010_0000) !== 0;
  const opc = (w >>> 21) & 0xf;
  if (!setsFlags && (opc & 0xc) === 0x8) {
    if (
      (w & 0x0fb8_0ff0) === 0x0128_0000 ||
      (w & 0x0fb8_f000) === 0x0328_f000
    ) {
      st.flags = null;
    }
    if ((w & 0x0200_0000) === 0 && rd < 0xf) killReg(st, rd);
    return;
  }
  if (setsFlags) st.flags = null;
  if ((opc & 0xc) !== 0x8) {
    if (rd === 0xf) onPcWrite(st);
    else killReg(st, rd);
  }
};

const invalidatePredicatedArmA32 = (st: MicroSolverState, w: number): void => {
  const rn = (w >>> 16) & 0xf;
  const rd = (w >>> 12) & 0xf;
  const writeBack = (w & 0x0100_0000) === 0 || (w & 0x0020_0000) !== 0;
  if ((w & 0x0c00_0000) === 0x0400_0000) {
    if (writeBack && rn < 0xf) killReg(st, rn);
    if ((w & 0x0010_0000) !== 0) {
      if (rd === 0xf) resetControlFlowState(st);
      else killReg(st, rd);
    }
    return;
  }
  if ((w & 0x0c00_0000) !== 0x0000_0000) {
    resetControlFlowState(st);
    return;
  }
  if ((w & 0x0200_0000) === 0 && (w & 0x0000_0090) === 0x0000_0090) {
    invalidatePredicatedArmA32Extra(st, w, writeBack);
    return;
  }
  if ((w & 0x0fb0_0000) === 0x0300_0000) {
    if (rd === 0xf) resetControlFlowState(st);
    else killReg(st, rd);
    return;
  }
  invalidateArmA32RegAlu(st, w, resetControlFlowState);
};

const decodeArmA32Mov16 = (st: MicroSolverState, w: number): boolean => {
  if ((w & 0x0ff0_0000) !== 0x0300_0000 && (w & 0x0ff0_0000) !== 0x0340_0000) {
    return false;
  }
  const rd = (w >>> 12) & 0xf;
  if (rd === 0xf) {
    recordControlJump(st);
    return true;
  }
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
};

const applyArmA32ImmAluOp = (
  st: MicroSolverState,
  spec: {
    readonly opc: number;
    readonly rn: number;
    readonly rd: number;
    readonly imm: bigint;
    readonly setsFlags: boolean;
    readonly fileOff: number;
  },
): void => {
  const { opc, rn, rd, imm, setsFlags, fileOff } = spec;
  if (opc === 0xd || opc === 0xf) {
    if (setsFlags) st.flags = null;
    setConstReg(st, rd, opc === 0xd ? imm : ~imm & 0xffff_ffffn);
    return;
  }
  if (opc === 0xc)
    return applyBitOr(st, { dst: rd, src: rn, mask: imm, setsFlags });
  if (opc === 0xe) {
    return applyBitClear(st, { dst: rd, src: rn, clearMask: imm, setsFlags });
  }
  if (opc === 0x8) {
    return applyAndTest(st, {
      dst: null,
      src: rn,
      keepMask: imm,
      setsFlags: true,
    });
  }
  if (opc === 0x0) {
    return applyAndTest(st, { dst: rd, src: rn, keepMask: imm, setsFlags });
  }
  if (opc === 0x2 && rd === rn && imm > 0n) {
    return stepCounterReg(st, rd, -imm, { fileOff, setsFlags });
  }
  if (setsFlags) st.flags = null;
  if ((opc & 0xc) !== 0x8) killReg(st, rd);
};

const decodeArmA32DataImm = (
  st: MicroSolverState,
  w: number,
  fileOff: number,
): boolean => {
  if ((w & 0x0c00_0000) !== 0x0000_0000 || (w & 0x0200_0000) === 0) {
    return false;
  }
  const setsFlags = (w & 0x0010_0000) !== 0;
  const opc = (w >>> 21) & 0xf;
  if (!setsFlags && (opc & 0xc) === 0x8) {
    if ((w & 0x0fb8_f000) === 0x0328_f000) st.flags = null;
    return true;
  }
  const rd = (w >>> 12) & 0xf;
  if (rd === 0xf && (opc & 0xc) !== 0x8) {
    recordControlJump(st);
    return true;
  }
  applyArmA32ImmAluOp(st, {
    opc,
    rn: (w >>> 16) & 0xf,
    rd,
    imm: rotateArmImm(w),
    setsFlags,
    fileOff,
  });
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
    readonly signExtended?: boolean;
    readonly preIndexed: boolean;
    readonly writeBack: boolean;
    readonly loc: { readonly fileOff: number; readonly pc: bigint };
  },
): void => {
  if (spec.isLoad && spec.rd === 0xf) {
    recordControlJump(st);
    return;
  }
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
      ...(spec.signExtended === undefined
        ? {}
        : { signExtended: spec.signExtended }),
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

const decodeArmA32HalfOrSignedMem = (
  st: MicroSolverState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): boolean => {
  if ((w & 0x0e40_0090) !== 0x0040_0090) return false;
  const sh = (w >>> 5) & 3;
  const isLoad = (w & 0x0010_0000) !== 0;
  if (sh !== 1 && !(isLoad && sh >= 2)) return false;
  const imm8 = BigInt((((w >>> 8) & 0xf) << 4) | (w & 0xf));
  const preIndexed = (w & 0x0100_0000) !== 0;
  emitArmA32MemOp(st, {
    rn: (w >>> 16) & 0xf,
    rd: (w >>> 12) & 0xf,
    disp: (w & 0x0080_0000) !== 0 ? imm8 : -imm8,
    width: sh === 2 ? 1 : 2,
    isLoad,
    signExtended: sh >= 2,
    preIndexed,
    writeBack: !preIndexed || (w & 0x0020_0000) !== 0,
    loc,
  });
  return true;
};

const invalidateArmA32Fallback = (
  st: MicroSolverState,
  w: number,
  writeBack: boolean,
): void => {
  const rn = (w >>> 16) & 0xf;
  const rd = (w >>> 12) & 0xf;
  if ((w & 0x0e00_0000) === 0x0000_0000) {
    if ((w & 0x0000_0090) === 0x0000_0090) {
      invalidatePredicatedArmA32Extra(st, w, writeBack);
      return;
    }
    invalidateArmA32RegAlu(st, w, recordControlJump);
    return;
  }
  if ((w & 0x0e00_0010) === 0x0600_0000) {
    if (writeBack && rn < 0xf) killReg(st, rn);
    if ((w & 0x0010_0000) !== 0) {
      if (rd === 0xf) recordControlJump(st);
      else killReg(st, rd);
    }
    return;
  }
  if ((w & 0x0f10_0010) === 0x0e10_0010) {
    if (rd === 0xf) st.flags = null;
    else killReg(st, rd);
    return;
  }
  if ((w & 0x0010_0000) !== 0) st.flags = null;
  if (rd === 0xf) recordControlJump(st);
  else killReg(st, rd);
};

const decodeArmA32Word = (
  st: MicroSolverState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  if (decodeArmA32CtrlOrLdm(st, w, loc)) return;
  if (w >>> 28 < 0xe) {
    invalidatePredicatedArmA32(st, w);
    return;
  }
  if (decodeArmA32Mov16(st, w)) return;
  if (decodeArmA32DataImm(st, w, loc.fileOff)) return;
  const rn = (w >>> 16) & 0xf;
  const rd = (w >>> 12) & 0xf;
  const u = (w & 0x0080_0000) !== 0;
  const preIndexed = (w & 0x0100_0000) !== 0;
  const writeBack = !preIndexed || (w & 0x0020_0000) !== 0;
  if ((w & 0x0f7f_0000) === 0x051f_0000) {
    if (rd === 0xf) {
      recordControlJump(st);
      return;
    }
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
  if (decodeArmA32HalfOrSignedMem(st, w, loc)) return;
  invalidateArmA32Fallback(st, w, writeBack);
};

function* decodeArmA32Stream(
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
    enterInstructionOffset(st, fileOff);
    decodeArmA32Word(st, reader.u32(off), {
      fileOff,
      pc: st.ctx.baseAddress + BigInt(fileOff),
    });
  }
  return off;
}

export interface DecodedBitfieldStream {
  readonly events: readonly RawDecodedBitfieldEvent[];
  readonly omittedEvents: number;
  readonly consumedBytes: number;
}

/** Cooperative single-owner Micro-IR stream solver across all 5 CPU architectures. */
export function* decodeHardwareBitfieldEventsSteps(options: {
  readonly architecture: BitfieldArchitecture;
  readonly scanBytes: Buffer;
  readonly literalBytes: Buffer;
  readonly scanOffset: number;
  readonly baseAddress: bigint;
  readonly maxOperations?: number;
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
    ...(options.maxOperations === undefined
      ? {}
      : { maxEvents: options.maxOperations }),
    isTargetMmio: (addr) =>
      options.hasExplicitSvdAddress(addr) ||
      isPlausibleMmioAddr(options.architecture, addr),
  });

  const consumedBytes =
    options.architecture === "arm-thumb"
      ? yield* decodeArmThumbStream(st)
      : options.architecture === "riscv32" || options.architecture === "riscv64"
        ? yield* decodeRiscvStream(st)
        : options.architecture === "mips32le"
          ? yield* decodeMips32Stream(st)
          : yield* decodeArmA32Stream(st);

  return { events: st.events, omittedEvents: st.omittedEvents, consumedBytes };
}
