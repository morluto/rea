import { readUint32At } from "../binaryContainer.js";
import type { BitfieldArchitecture } from "./firmwareRegisterBitfields.js";
import {
  lowerArmThumbToMicroOps,
  readPoolWord,
  signExtend32,
  type FrontendScanContext,
  type HardwareMicroOp,
  type RawDecodedBitfieldEvent,
} from "./firmwareRegisterBitfieldsMicroIr.js";
import { lowerRiscvToMicroOps } from "./firmwareRegisterBitfieldsRiscvIr.js";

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

interface FixedWidthState {
  readonly ctx: FrontendScanContext;
  readonly consts: Map<number, bigint>;
  readonly ops: HardwareMicroOp[];
}

const decodeMips32Alu = (
  st: FixedWidthState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): boolean => {
  const op = w >>> 26;
  const rs = (w >>> 21) & 0x1f;
  const rt = (w >>> 16) & 0x1f;
  const imm16 = w & 0xffff;
  if (op === 0x0f && rt !== 0) {
    const v = (imm16 << 16) >>> 0;
    st.consts.set(rt, BigInt(v));
    st.ops.push({
      kind: "const_set",
      offset: loc.fileOff,
      pc: loc.pc,
      dst: rt,
      value: v,
    });
    return true;
  }
  if (op === 0x0d && rt !== 0) {
    if (rs === 0 || st.consts.has(rs)) {
      const base = rs === 0 ? 0 : Number(st.consts.get(rs)!);
      const v = (base | imm16) >>> 0;
      st.consts.set(rt, BigInt(v));
      st.ops.push({
        kind: "const_set",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rt,
        value: v,
      });
    } else {
      st.ops.push({
        kind: "bit_or",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rt,
        src: rs,
        mask: imm16,
      });
    }
    return true;
  }
  if (op === 0x0c && rt !== 0) {
    st.ops.push({
      kind: "bit_clear",
      offset: loc.fileOff,
      pc: loc.pc,
      dst: rt,
      src: rs,
      clearMask: ~imm16 >>> 0,
    });
    st.ops.push({
      kind: "bit_test",
      offset: loc.fileOff,
      pc: loc.pc,
      src: rs,
      mask: imm16,
    });
    return true;
  }
  if (op === 0x08 && rt === rs && signExtend32(imm16, 16) === -1n) {
    st.ops.push({
      kind: "counter_step",
      offset: loc.fileOff,
      pc: loc.pc,
      reg: rt,
    });
    return true;
  }
  return false;
};

const decodeMips32Word = (
  st: FixedWidthState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  if (decodeMips32Alu(st, w, loc)) return;
  const op = w >>> 26;
  const rs = (w >>> 21) & 0x1f;
  const rt = (w >>> 16) & 0x1f;
  const imm16 = w & 0xffff;
  const cRs = st.consts.get(rs);
  if ((op === 0x23 || op === 0x2b) && cRs !== undefined) {
    const addr = (cRs + signExtend32(imm16, 16)) & 0xffff_ffffn;
    if (op === 0x23) {
      st.consts.delete(rt);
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
  } else if ((op === 0x04 || op === 0x05) && rt === 0) {
    const disp = Number(signExtend32(imm16 << 2, 18));
    const targetOff = loc.fileOff + 4 + disp;
    if (disp < 0 && targetOff >= st.ctx.scanOffset) {
      st.ops.push({
        kind: "cond_branch_back",
        offset: loc.fileOff,
        pc: loc.pc,
        targetOffset: targetOff,
        branchWhenZero: op === 0x04,
      });
    }
  }
};

const rotateArmImm = (w: number): number => {
  const rot = ((w >>> 8) & 0xf) * 2;
  const imm8 = w & 0xff;
  return rot === 0 ? imm8 : ((imm8 >>> rot) | (imm8 << (32 - rot))) >>> 0;
};

const decodeArmA32Word = (
  st: FixedWidthState,
  w: number,
  loc: { readonly fileOff: number; readonly pc: bigint },
): void => {
  const rn = (w >>> 16) & 0xf;
  const rd = (w >>> 12) & 0xf;
  const u = (w & 0x0080_0000) !== 0;
  if ((w & 0x0f7f_0000) === 0x051f_0000) {
    const imm12 = w & 0xfff;
    const poolOff = u ? loc.fileOff + 8 + imm12 : loc.fileOff + 8 - imm12;
    const loaded = readPoolWord(st.ctx, poolOff);
    if (loaded !== null) {
      st.consts.set(rd, BigInt(loaded >>> 0));
      st.ops.push({
        kind: "const_set",
        offset: loc.fileOff,
        pc: loc.pc,
        dst: rd,
        value: loaded >>> 0,
      });
    }
    return;
  }
  if ((w & 0x0fe0_0000) === 0x0380_0000) {
    st.ops.push({
      kind: "bit_or",
      offset: loc.fileOff,
      pc: loc.pc,
      dst: rd,
      src: rn,
      mask: rotateArmImm(w),
    });
    return;
  }
  if ((w & 0x0fe0_0000) === 0x03c0_0000) {
    st.ops.push({
      kind: "bit_clear",
      offset: loc.fileOff,
      pc: loc.pc,
      dst: rd,
      src: rn,
      clearMask: rotateArmImm(w),
    });
    return;
  }
  const base = st.consts.get(rn);
  if (base === undefined || rn === 0xf) return;
  const imm12 = BigInt(w & 0xfff);
  const addr = u
    ? (base + imm12) & 0xffff_ffffn
    : (base - imm12) & 0xffff_ffffn;
  if ((w & 0x0f70_0000) === 0x0510_0000) {
    st.consts.delete(rd);
    st.ops.push({
      kind: "mmio_load",
      offset: loc.fileOff,
      pc: loc.pc,
      dst: rd,
      addr,
    });
  } else if ((w & 0x0f70_0000) === 0x0500_0000) {
    st.ops.push({
      kind: "mmio_store",
      offset: loc.fileOff,
      pc: loc.pc,
      srcValReg: rd,
      addr,
    });
  }
};

const lowerArmA32OrMipsToMicroOps = (
  arch: "arm-a32" | "mips32le",
  ctx: FrontendScanContext,
): HardwareMicroOp[] => {
  const st: FixedWidthState = { ctx, consts: new Map(), ops: [] };
  for (let off = 0; off + 4 <= ctx.scanBytes.length; off += 4) {
    const w = readUint32At(ctx.scanBytes, off, true);
    const fileOff = ctx.scanOffset + off;
    const loc = { fileOff, pc: ctx.baseAddress + BigInt(fileOff) };
    if (arch === "mips32le") decodeMips32Word(st, w, loc);
    else decodeArmA32Word(st, w, loc);
  }
  return st.ops;
};

interface RegDataflow {
  readonly kind: "const" | "rmw";
  readonly constVal: number;
  readonly originAddr: bigint;
  readonly setMask: number;
  readonly clearMask: number;
}

interface SolverState {
  readonly regs: Map<number, RegDataflow>;
  readonly events: RawDecodedBitfieldEvent[];
  readonly isTargetMmio: (addr: bigint) => boolean;
  lastTest: {
    readonly loadOffset: number;
    readonly addr: bigint;
    readonly mask: number;
  } | null;
}

const applyBitwiseDataflow = (
  solver: SolverState,
  op: Extract<HardwareMicroOp, { kind: "bit_or" | "bit_clear" }>,
): void => {
  const prev = solver.regs.get(op.src);
  if (prev === undefined) return;
  if (op.kind === "bit_or") {
    solver.regs.set(
      op.dst,
      prev.kind === "rmw"
        ? {
            ...prev,
            setMask: (prev.setMask | op.mask) >>> 0,
            clearMask: (prev.clearMask & ~op.mask) >>> 0,
          }
        : { ...prev, constVal: (prev.constVal | op.mask) >>> 0 },
    );
  } else {
    solver.regs.set(
      op.dst,
      prev.kind === "rmw"
        ? {
            ...prev,
            clearMask: (prev.clearMask | op.clearMask) >>> 0,
            setMask: (prev.setMask & ~op.clearMask) >>> 0,
          }
        : { ...prev, constVal: (prev.constVal & ~op.clearMask) >>> 0 },
    );
  }
};

const emitStoreEvent = (
  solver: SolverState,
  op: Extract<HardwareMicroOp, { kind: "mmio_store" }>,
): void => {
  if (!solver.isTargetMmio(op.addr)) return;
  const valFlow = solver.regs.get(op.srcValReg);
  if (
    valFlow?.kind === "rmw" &&
    valFlow.originAddr === op.addr &&
    (valFlow.setMask !== 0 || valFlow.clearMask !== 0)
  ) {
    solver.events.push({
      kind: "read_modify_write",
      instructionOffset: op.offset,
      instructionAddress: op.pc,
      targetAddress: op.addr,
      writtenValue: null,
      setMask: valFlow.setMask,
      clearedMask: valFlow.clearMask,
      polledMask: null,
      pollCondition: null,
      hasTimeoutGuard: null,
    });
  } else if (valFlow?.kind === "const") {
    solver.events.push({
      kind: "direct_constant_write",
      instructionOffset: op.offset,
      instructionAddress: op.pc,
      targetAddress: op.addr,
      writtenValue: valFlow.constVal,
      setMask: null,
      clearedMask: null,
      polledMask: null,
      pollCondition: null,
      hasTimeoutGuard: null,
    });
  }
};

const hasCounterStepInRange = (
  microOps: readonly HardwareMicroOp[],
  endIdx: number,
  targetOffset: number,
): boolean => {
  for (let back = endIdx - 1; back >= 0; back -= 1) {
    const earlier = microOps[back]!;
    if (earlier.offset < targetOffset) break;
    if (earlier.kind === "counter_step") return true;
  }
  return false;
};

/** Universal Micro-IR solver: identical across all 5 CPU architectures. */
export const decodeHardwareBitfieldEvents = (options: {
  readonly architecture: BitfieldArchitecture;
  readonly scanBytes: Buffer;
  readonly literalBytes: Buffer;
  readonly scanOffset: number;
  readonly baseAddress: bigint;
  readonly hasExplicitSvdAddress: (addr: bigint) => boolean;
}): RawDecodedBitfieldEvent[] => {
  const ctx: FrontendScanContext = {
    scanBytes: options.scanBytes,
    literalBytes: options.literalBytes,
    scanOffset: options.scanOffset,
    baseAddress: options.baseAddress,
  };
  const microOps =
    options.architecture === "arm-thumb"
      ? lowerArmThumbToMicroOps(ctx)
      : options.architecture === "riscv32" || options.architecture === "riscv64"
        ? lowerRiscvToMicroOps(ctx)
        : lowerArmA32OrMipsToMicroOps(options.architecture, ctx);

  const solver: SolverState = {
    regs: new Map([
      [
        0,
        {
          kind: "const",
          constVal: 0,
          originAddr: 0n,
          setMask: 0,
          clearMask: 0,
        },
      ],
    ]),
    events: [],
    isTargetMmio: (addr) =>
      options.hasExplicitSvdAddress(addr) ||
      isPlausibleMmioAddr(options.architecture, addr),
    lastTest: null,
  };

  for (let idx = 0; idx < microOps.length; idx += 1) {
    const op = microOps[idx]!;
    if (op.kind === "const_set") {
      solver.regs.set(op.dst, {
        kind: "const",
        constVal: op.value >>> 0,
        originAddr: 0n,
        setMask: 0,
        clearMask: 0,
      });
    } else if (op.kind === "mmio_load") {
      if (solver.isTargetMmio(op.addr)) {
        solver.regs.set(op.dst, {
          kind: "rmw",
          constVal: 0,
          originAddr: op.addr,
          setMask: 0,
          clearMask: 0,
        });
      } else {
        solver.regs.delete(op.dst);
      }
    } else if (op.kind === "bit_or" || op.kind === "bit_clear") {
      applyBitwiseDataflow(solver, op);
    } else if (op.kind === "bit_test") {
      const prev = solver.regs.get(op.src);
      if (prev?.kind === "rmw") {
        solver.lastTest = {
          loadOffset: op.offset,
          addr: prev.originAddr,
          mask: op.mask >>> 0,
        };
      }
    } else if (op.kind === "mmio_store") {
      emitStoreEvent(solver, op);
    } else if (
      op.kind === "cond_branch_back" &&
      solver.lastTest !== null &&
      op.targetOffset <= solver.lastTest.loadOffset
    ) {
      solver.events.push({
        kind: "status_poll_loop",
        instructionOffset: op.offset,
        instructionAddress: op.pc,
        targetAddress: solver.lastTest.addr,
        writtenValue: null,
        setMask: null,
        clearedMask: null,
        polledMask: solver.lastTest.mask,
        pollCondition: op.branchWhenZero
          ? "wait_until_any_set"
          : "wait_until_all_clear",
        hasTimeoutGuard: hasCounterStepInRange(microOps, idx, op.targetOffset),
      });
      solver.lastTest = null;
    }
  }
  return solver.events;
};
