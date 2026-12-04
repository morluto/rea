import { readUint32At } from "../binaryContainer.js";

export type AccessByteWidth = 1 | 2 | 4 | 8;

export interface RawDecodedBitfieldEvent {
  readonly kind:
    | "direct_constant_write"
    | "read_modify_write"
    | "status_poll_loop";
  readonly instructionOffset: number;
  readonly instructionAddress: bigint;
  readonly targetAddress: bigint;
  readonly accessBytes: AccessByteWidth;
  readonly writtenValue: bigint | null;
  readonly setMask: bigint | null;
  readonly clearedMask: bigint | null;
  readonly polledMask: bigint | null;
  readonly pollCondition: "wait_until_any_set" | "wait_until_all_clear" | null;
  readonly hasTimeoutGuard: boolean | null;
}

export interface FrontendScanContext {
  readonly scanBytes: Buffer;
  readonly literalBytes: Buffer;
  readonly scanOffset: number;
  readonly baseAddress: bigint;
}

export type RegFact =
  | { readonly kind: "const"; readonly value: bigint }
  | {
      readonly kind: "rmw";
      readonly originAddr: bigint;
      readonly accessBytes: AccessByteWidth;
      readonly loadOffset: number;
      readonly setMask: bigint;
      readonly clearMask: bigint;
    }
  | {
      readonly kind: "tested";
      readonly originAddr: bigint;
      readonly accessBytes: AccessByteWidth;
      readonly loadOffset: number;
      readonly mask: bigint;
    };

export type FlagsFact =
  | {
      readonly kind: "mmio_bits";
      readonly originAddr: bigint;
      readonly accessBytes: AccessByteWidth;
      readonly loadOffset: number;
      readonly mask: bigint;
    }
  | {
      readonly kind: "counter";
      readonly reg: number;
      readonly stepOffset: number;
    };

export interface MicroSolverState {
  readonly ctx: FrontendScanContext;
  readonly hasZeroReg: boolean;
  readonly is64Bit: boolean;
  readonly archMask: bigint;
  readonly isTargetMmio: (addr: bigint) => boolean;
  readonly maxEvents: number;
  readonly regs: Map<number, RegFact>;
  readonly lastCounterStepByReg: Map<number, number>;
  readonly joinOffsets: Set<number>;
  readonly events: RawDecodedBitfieldEvent[];
  omittedEvents: number;
  flags: FlagsFact | null;
  mipsDelayBarrier: number | "unknown" | null;
  lastGuardedExit: {
    readonly stepOffset: number;
    readonly exitTargetOffset: number;
  } | null;
}

export const createMicroSolverState = (spec: {
  readonly ctx: FrontendScanContext;
  readonly hasZeroReg: boolean;
  readonly is64Bit: boolean;
  readonly isTargetMmio: (addr: bigint) => boolean;
  readonly maxEvents?: number;
}): MicroSolverState => ({
  ctx: spec.ctx,
  hasZeroReg: spec.hasZeroReg,
  is64Bit: spec.is64Bit,
  archMask: spec.is64Bit ? 0xffff_ffff_ffff_ffffn : 0xffff_ffffn,
  isTargetMmio: spec.isTargetMmio,
  maxEvents: spec.maxEvents ?? Number.MAX_SAFE_INTEGER,
  regs: new Map(),
  lastCounterStepByReg: new Map(),
  joinOffsets: new Set(),
  events: [],
  omittedEvents: 0,
  flags: null,
  mipsDelayBarrier: null,
  lastGuardedExit: null,
});

const trackJoinOffset = (st: MicroSolverState, targetOffset: number): void => {
  if (targetOffset < st.ctx.scanOffset + st.ctx.scanBytes.length) {
    st.joinOffsets.add(targetOffset);
  }
};

const canRetainEvent = (st: MicroSolverState): boolean => {
  if (st.events.length >= st.maxEvents) {
    st.omittedEvents += 1;
    return false;
  }
  return true;
};

export const resetControlFlowState = (st: MicroSolverState): void => {
  st.regs.clear();
  st.lastCounterStepByReg.clear();
  st.flags = null;
  st.lastGuardedExit = null;
};

export const enterInstructionOffset = (
  st: MicroSolverState,
  fileOff: number,
): void => {
  if (st.joinOffsets.delete(fileOff)) resetControlFlowState(st);
};

export const recordControlJump = (
  st: MicroSolverState,
  forwardTargetOff?: number,
): void => {
  resetControlFlowState(st);
  if (forwardTargetOff !== undefined) trackJoinOffset(st, forwardTargetOff);
};

export const accessMaskForWidth = (width: AccessByteWidth): bigint => {
  if (width === 1) return 0xffn;
  if (width === 2) return 0xffffn;
  if (width === 4) return 0xffff_ffffn;
  return 0xffff_ffff_ffff_ffffn;
};

export const signExtend32 = (val: number, bits: number): bigint => {
  const shift = 32 - bits;
  return BigInt((val << shift) >> shift);
};

export const getRegFact = (
  st: MicroSolverState,
  reg: number,
): RegFact | undefined => {
  if (st.hasZeroReg && reg === 0) return { kind: "const", value: 0n };
  return st.regs.get(reg);
};

export const getConstReg = (
  st: MicroSolverState,
  reg: number,
): bigint | undefined => {
  const f = getRegFact(st, reg);
  return f?.kind === "const" ? f.value : undefined;
};

export const setConstReg = (
  st: MicroSolverState,
  reg: number,
  value: bigint,
): void => {
  if (st.hasZeroReg && reg === 0) return;
  st.regs.set(reg, { kind: "const", value: value & st.archMask });
};

export const killReg = (st: MicroSolverState, reg: number): void => {
  if (st.hasZeroReg && reg === 0) return;
  st.regs.delete(reg);
};

export const stepCounterReg = (
  st: MicroSolverState,
  reg: number,
  delta: bigint,
  loc: { readonly fileOff: number; readonly setsFlags: boolean },
): void => {
  if (st.hasZeroReg && reg === 0) return;
  const prev = getRegFact(st, reg);
  if (prev?.kind === "const") {
    setConstReg(st, reg, prev.value + delta);
  } else {
    killReg(st, reg);
  }
  if (delta < 0n) {
    st.lastCounterStepByReg.set(reg, loc.fileOff);
    if (loc.setsFlags) {
      st.flags = { kind: "counter", reg, stepOffset: loc.fileOff };
    }
  } else if (loc.setsFlags) {
    st.flags = null;
  }
};

export const applyBitOr = (
  st: MicroSolverState,
  spec: {
    readonly dst: number;
    readonly src: number;
    readonly mask: bigint;
    readonly setsFlags: boolean;
  },
): void => {
  if (spec.setsFlags) st.flags = null;
  if (st.hasZeroReg && spec.dst === 0) return;
  const m = spec.mask & st.archMask;
  const prev = getRegFact(st, spec.src);
  if (prev === undefined) {
    killReg(st, spec.dst);
    return;
  }
  if (prev.kind === "const") {
    setConstReg(st, spec.dst, prev.value | m);
    return;
  }
  if (prev.kind === "rmw") {
    const laneMask = accessMaskForWidth(prev.accessBytes);
    st.regs.set(spec.dst, {
      ...prev,
      setMask: (prev.setMask | m) & laneMask,
      clearMask: prev.clearMask & ~m & laneMask,
    });
    return;
  }
  killReg(st, spec.dst);
};

export const applyBitClear = (
  st: MicroSolverState,
  spec: {
    readonly dst: number;
    readonly src: number;
    readonly clearMask: bigint;
    readonly setsFlags: boolean;
  },
): void => {
  if (spec.setsFlags) st.flags = null;
  if (st.hasZeroReg && spec.dst === 0) return;
  const clr = spec.clearMask & st.archMask;
  const prev = getRegFact(st, spec.src);
  if (prev === undefined) {
    killReg(st, spec.dst);
    return;
  }
  if (prev.kind === "const") {
    setConstReg(st, spec.dst, prev.value & ~clr);
    return;
  }
  if (prev.kind === "rmw") {
    const laneMask = accessMaskForWidth(prev.accessBytes);
    st.regs.set(spec.dst, {
      ...prev,
      clearMask: (prev.clearMask | clr) & laneMask,
      setMask: prev.setMask & ~clr & laneMask,
    });
    return;
  }
  killReg(st, spec.dst);
};

export const applyAndTest = (
  st: MicroSolverState,
  spec: {
    readonly dst: number | null;
    readonly src: number;
    readonly keepMask: bigint;
    readonly setsFlags: boolean;
  },
): void => {
  const prev = getRegFact(st, spec.src);
  const keep = spec.keepMask & st.archMask;
  if (prev?.kind === "rmw" || prev?.kind === "tested") {
    const laneMask = accessMaskForWidth(prev.accessBytes);
    const forcedNonzero =
      prev.kind === "rmw" && (prev.setMask & keep & laneMask) !== 0n;
    const effMask =
      prev.kind === "tested"
        ? prev.mask & keep & laneMask
        : keep & ~prev.clearMask & laneMask;
    st.flags =
      spec.setsFlags && !forcedNonzero && effMask !== 0n
        ? {
            kind: "mmio_bits",
            originAddr: prev.originAddr,
            accessBytes: prev.accessBytes,
            loadOffset: prev.loadOffset,
            mask: effMask,
          }
        : spec.setsFlags
          ? null
          : st.flags;
    if (spec.dst !== null && !(st.hasZeroReg && spec.dst === 0)) {
      st.regs.set(
        spec.dst,
        prev.kind === "rmw"
          ? {
              kind: "rmw",
              originAddr: prev.originAddr,
              accessBytes: prev.accessBytes,
              loadOffset: prev.loadOffset,
              setMask: prev.setMask & keep & laneMask,
              clearMask: (prev.clearMask | ~keep) & laneMask,
            }
          : { ...prev, mask: effMask },
      );
    }
    return;
  }
  if (spec.setsFlags) st.flags = null;
  if (spec.dst !== null) {
    if (prev?.kind === "const") setConstReg(st, spec.dst, prev.value & keep);
    else killReg(st, spec.dst);
  }
};

export const recordMmioLoad = (
  st: MicroSolverState,
  spec: {
    readonly fileOff: number;
    readonly dst: number;
    readonly addr: bigint;
    readonly accessBytes: AccessByteWidth;
  },
): void => {
  const maskedAddr = spec.addr & st.archMask;
  if (st.hasZeroReg && spec.dst === 0) return;
  if (st.isTargetMmio(maskedAddr)) {
    st.regs.set(spec.dst, {
      kind: "rmw",
      originAddr: maskedAddr,
      accessBytes: spec.accessBytes,
      loadOffset: spec.fileOff,
      setMask: 0n,
      clearMask: 0n,
    });
  } else {
    killReg(st, spec.dst);
  }
};

const baseNullEvent = {
  writtenValue: null,
  setMask: null,
  clearedMask: null,
  polledMask: null,
  pollCondition: null,
  hasTimeoutGuard: null,
} as const;

export const recordMmioStore = (
  st: MicroSolverState,
  spec: {
    readonly fileOff: number;
    readonly pc: bigint;
    readonly srcValReg: number;
    readonly addr: bigint;
    readonly accessBytes: AccessByteWidth;
  },
): void => {
  const maskedAddr = spec.addr & st.archMask;
  if (!st.isTargetMmio(maskedAddr)) return;
  const valFlow = getRegFact(st, spec.srcValReg);
  const laneMask = accessMaskForWidth(spec.accessBytes);
  if (
    valFlow?.kind === "rmw" &&
    valFlow.originAddr === maskedAddr &&
    valFlow.accessBytes === spec.accessBytes
  ) {
    const sMask = valFlow.setMask & laneMask;
    const cMask = valFlow.clearMask & laneMask;
    if ((sMask !== 0n || cMask !== 0n) && canRetainEvent(st)) {
      st.events.push({
        ...baseNullEvent,
        kind: "read_modify_write",
        instructionOffset: spec.fileOff,
        instructionAddress: spec.pc,
        targetAddress: maskedAddr,
        accessBytes: spec.accessBytes,
        setMask: sMask,
        clearedMask: cMask,
      });
    }
    return;
  }
  if (valFlow?.kind === "const" && canRetainEvent(st)) {
    st.events.push({
      ...baseNullEvent,
      kind: "direct_constant_write",
      instructionOffset: spec.fileOff,
      instructionAddress: spec.pc,
      targetAddress: maskedAddr,
      accessBytes: spec.accessBytes,
      writtenValue: valFlow.value & laneMask,
    });
  }
};

export const recordForwardCondExit = (
  st: MicroSolverState,
  targetOffset: number,
  condReg: number | "flags",
): void => {
  trackJoinOffset(st, targetOffset);
  const stepOff =
    condReg === "flags"
      ? st.flags?.kind === "counter"
        ? st.flags.stepOffset
        : undefined
      : st.lastCounterStepByReg.get(condReg);
  if (stepOff !== undefined) {
    st.lastGuardedExit = {
      stepOffset: stepOff,
      exitTargetOffset: targetOffset,
    };
  }
};

const extractRegPollSource = (fact: RegFact | undefined) => {
  if (fact === undefined || fact.kind === "const") return null;
  const laneMask = accessMaskForWidth(fact.accessBytes);
  if (fact.kind === "tested") return fact.mask === 0n ? null : fact;
  if (fact.setMask !== 0n) return null;
  const mask = fact.clearMask === 0n ? laneMask : ~fact.clearMask & laneMask;
  return mask === 0n
    ? null
    : {
        originAddr: fact.originAddr,
        accessBytes: fact.accessBytes,
        loadOffset: fact.loadOffset,
        mask,
      };
};

export const recordBackwardCondBranch = (
  st: MicroSolverState,
  spec: {
    readonly fileOff: number;
    readonly pc: bigint;
    readonly targetOffset: number;
    readonly branchWhenZero: boolean;
    readonly condSource: number | "flags";
  },
): void => {
  const pollSrc =
    spec.condSource === "flags"
      ? st.flags?.kind === "mmio_bits"
        ? st.flags
        : null
      : extractRegPollSource(getRegFact(st, spec.condSource));
  if (pollSrc === null || spec.targetOffset > pollSrc.loadOffset) return;
  if (canRetainEvent(st)) {
    const guarded =
      st.lastGuardedExit !== null &&
      st.lastGuardedExit.stepOffset >= spec.targetOffset &&
      st.lastGuardedExit.exitTargetOffset > spec.fileOff;
    st.events.push({
      ...baseNullEvent,
      kind: "status_poll_loop",
      instructionOffset: spec.fileOff,
      instructionAddress: spec.pc,
      targetAddress: pollSrc.originAddr,
      accessBytes: pollSrc.accessBytes,
      polledMask: pollSrc.mask,
      pollCondition: spec.branchWhenZero
        ? "wait_until_any_set"
        : "wait_until_all_clear",
      hasTimeoutGuard: guarded,
    });
  }
  if (spec.condSource === "flags") st.flags = null;
};

export const readPoolWord = (
  ctx: FrontendScanContext,
  targetOff: number,
): number | null => {
  const rel = targetOff - ctx.scanOffset;
  if (rel < 0) return null;
  if (rel + 4 <= ctx.scanBytes.length) {
    return readUint32At(ctx.scanBytes, rel, true);
  }
  const litRel = rel - ctx.scanBytes.length;
  if (litRel >= 0 && litRel + 4 <= ctx.literalBytes.length) {
    return readUint32At(ctx.literalBytes, litRel, true);
  }
  const totalAvail = ctx.scanBytes.length + ctx.literalBytes.length;
  if (rel < ctx.scanBytes.length && rel + 4 <= totalAvail) {
    const straddle = Buffer.allocUnsafe(4);
    for (let i = 0; i < 4; i += 1) {
      const idx = rel + i;
      straddle[i] =
        idx < ctx.scanBytes.length
          ? ctx.scanBytes[idx]!
          : ctx.literalBytes[idx - ctx.scanBytes.length]!;
    }
    return readUint32At(straddle, 0, true);
  }
  return null;
};
