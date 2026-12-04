import { readUint32At } from "../binaryContainer.js";
import type { BitfieldArchitecture } from "./firmwareRegisterBitfields.js";
import {
  killReg,
  recordMmioLoad,
  recordMmioStore,
  type AccessByteWidth,
  type FrontendScanContext,
  type MicroSolverState,
} from "./firmwareRegisterBitfieldsMicroIr.js";

export const isPlausibleMmioAddr = (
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

export const killRegMask = (
  st: MicroSolverState,
  mask: number,
  n: number,
): void => {
  for (let r = 0; r < n; r += 1) {
    if ((mask & (1 << r)) !== 0) killReg(st, r);
  }
};

export const emitMmioAccess = (
  st: MicroSolverState,
  loc: { readonly fileOff: number; readonly pc: bigint },
  s: {
    readonly rt: number;
    readonly addr: bigint;
    readonly width: AccessByteWidth;
    readonly isLoad: boolean;
    readonly signExtended?: boolean;
  },
): void => {
  if (s.isLoad) {
    recordMmioLoad(st, {
      fileOff: loc.fileOff,
      dst: s.rt,
      addr: s.addr,
      accessBytes: s.width,
      signExtended: s.signExtended ?? false,
    });
  } else {
    recordMmioStore(st, {
      fileOff: loc.fileOff,
      pc: loc.pc,
      srcValReg: s.rt,
      addr: s.addr,
      accessBytes: s.width,
    });
  }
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
