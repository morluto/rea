import { readUint16At, readUint32At } from "../binaryContainer.js";

type M68kSize = "byte" | "word" | "long";

const m68kIndexExtBytes = (scanBytes: Buffer, extOff: number): number => {
  const ext = readUint16At(scanBytes, extOff, false);
  if (ext === undefined || (ext & 0x0100) === 0) return 2;
  const bd = (ext >>> 4) & 3;
  const iis = ext & 7;
  const bdBytes = bd === 2 ? 2 : bd === 3 ? 4 : 0;
  const odBytes = iis === 2 || iis === 6 ? 2 : iis === 3 || iis === 7 ? 4 : 0;
  return 2 + bdBytes + odBytes;
};

const m68kEaExtBytes = (
  scanBytes: Buffer,
  extOff: number,
  ea: number,
  sizeCode: M68kSize,
): number | null => {
  const mode = (ea >>> 3) & 7;
  const reg = ea & 7;
  if (mode <= 4) return 0;
  if (mode === 5) return 2;
  if (mode === 6) return m68kIndexExtBytes(scanBytes, extOff);
  if (reg === 0 || reg === 2) return 2;
  if (reg === 3) return m68kIndexExtBytes(scanBytes, extOff);
  if (reg === 1) return 4;
  if (reg === 4) return sizeCode === "long" ? 4 : 2;
  return null;
};

const emitM68kAbsLong = (
  scanBytes: Buffer,
  extOff: number,
  ea: number,
  onAddress: (addr: bigint) => void,
): void => {
  if (ea === 0x39 && extOff + 4 <= scanBytes.length) {
    onAddress(BigInt(readUint32At(scanBytes, extOff, false)! >>> 0));
  }
};

const stepM68kMove = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number => {
  const top = (opword >>> 12) & 0xf;
  const sizeCode: M68kSize = top === 2 ? "long" : top === 3 ? "word" : "byte";
  const srcEa = opword & 0x3f;
  const dstMode = (opword >>> 6) & 7;
  const dstReg = (opword >>> 9) & 7;
  if ((dstMode === 1 && top === 1) || (dstMode === 7 && dstReg >= 2)) {
    return off + 2;
  }
  const srcExt = m68kEaExtBytes(scanBytes, off + 2, srcEa, sizeCode);
  if (srcExt === null) return off + 2;
  const dstEa = (dstMode << 3) | dstReg;
  const dstExt = m68kEaExtBytes(scanBytes, off + 2 + srcExt, dstEa, sizeCode);
  if (dstExt === null) return off + 2;
  const nextOff = off + 2 + srcExt + dstExt;
  if (nextOff > scanBytes.length) return nextOff;
  emitM68kAbsLong(scanBytes, off + 2, srcEa, onAddress);
  emitM68kAbsLong(scanBytes, off + 2 + srcExt, dstEa, onAddress);
  return nextOff;
};

const M68K_IMM_OP_HIGH_BYTES = new Set([
  0x0000, 0x0200, 0x0400, 0x0600, 0x0a00, 0x0c00,
]);

const stepM68kGroup0 = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number => {
  if ((opword & 0xf138) === 0x0108) return off + 4;
  const ea = opword & 0x3f;
  if ((opword & 0x0100) !== 0) {
    const ext = m68kEaExtBytes(scanBytes, off + 2, ea, "byte") ?? 0;
    const nextOff = off + 2 + ext;
    if (nextOff <= scanBytes.length) {
      emitM68kAbsLong(scanBytes, off + 2, ea, onAddress);
    }
    return nextOff;
  }
  if ((opword & 0xff00) === 0x0800) {
    if (ea === 0x3c) return off + 2;
    const ext = m68kEaExtBytes(scanBytes, off + 4, ea, "byte");
    if (ext === null) return off + 2;
    const nextOff = off + 4 + ext;
    if (nextOff <= scanBytes.length) {
      emitM68kAbsLong(scanBytes, off + 4, ea, onAddress);
    }
    return nextOff;
  }
  if (!M68K_IMM_OP_HIGH_BYTES.has(opword & 0xff00)) return off + 2;
  const sz = (opword >>> 6) & 3;
  if (sz > 2) return off + 2;
  const immBytes = sz === 2 ? 4 : 2;
  if (ea === 0x3c) return off + 2 + immBytes;
  const sizeCode: M68kSize = sz === 2 ? "long" : sz === 1 ? "word" : "byte";
  const ext = m68kEaExtBytes(scanBytes, off + 2 + immBytes, ea, sizeCode);
  if (ext === null) return off + 2;
  const nextOff = off + 2 + immBytes + ext;
  if (nextOff <= scanBytes.length) {
    emitM68kAbsLong(scanBytes, off + 2 + immBytes, ea, onAddress);
  }
  return nextOff;
};

const emitCompleteEa = (
  scanBytes: Buffer,
  extOff: number,
  ext: number,
  target: { readonly ea: number; readonly onAddress: (addr: bigint) => void },
): number => {
  const nextOff = extOff + ext;
  if (nextOff <= scanBytes.length) {
    emitM68kAbsLong(scanBytes, extOff, target.ea, target.onAddress);
  }
  return nextOff;
};

const stepM68kGroup4 = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number => {
  if ((opword & 0xfff8) === 0x4808) return off + 6;
  if (
    (opword & 0xfff8) === 0x4e50 ||
    opword === 0x4e72 ||
    opword === 0x4e74 ||
    (opword & 0xfffe) === 0x4e7a
  ) {
    return off + 4;
  }
  if ((opword & 0xfff0) >= 0x4e40 && (opword & 0xfff0) <= 0x4e70) {
    return off + 2;
  }
  const ea = opword & 0x3f;
  if ((opword & 0xff80) === 0x4c00 || (opword & 0xfb80) === 0x4880) {
    if (ea >>> 3 <= 1) return off + 2;
    const sz: M68kSize = (opword & 0x0040) !== 0 ? "long" : "word";
    const ext = m68kEaExtBytes(scanBytes, off + 4, ea, sz);
    return ext === null
      ? off + 2
      : emitCompleteEa(scanBytes, off + 4, ext, { ea, onAddress });
  }
  if ((opword & 0xff80) === 0x4e80) {
    return off + 2 + (m68kEaExtBytes(scanBytes, off + 2, ea, "long") ?? 0);
  }
  const szBits = (opword >>> 6) & 3;
  const sz: M68kSize =
    (opword & 0xf1c0) === 0x41c0 || szBits === 2
      ? "long"
      : szBits === 0
        ? "byte"
        : "word";
  const ext = m68kEaExtBytes(scanBytes, off + 2, ea, sz);
  return ext === null
    ? off + 2
    : emitCompleteEa(scanBytes, off + 2, ext, { ea, onAddress });
};

const stepM68kGroup5 = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number => {
  if ((opword & 0xf0f8) === 0x50c8) return off + 4;
  if ((opword & 0xf0f8) === 0x50f8) {
    const reg = opword & 7;
    if (reg >= 2 && reg <= 4) {
      return off + (reg === 2 ? 4 : reg === 3 ? 6 : 2);
    }
  }
  const szBits = (opword >>> 6) & 3;
  const sz: M68kSize = szBits === 2 ? "long" : szBits === 1 ? "word" : "byte";
  const ea = opword & 0x3f;
  const ext = m68kEaExtBytes(scanBytes, off + 2, ea, sz);
  return ext === null
    ? off + 2
    : emitCompleteEa(scanBytes, off + 2, ext, { ea, onAddress });
};

const isM68kAluRegOnlyOp = (opword: number, opmode: number): boolean => {
  if (opmode < 4 || opmode > 6) return false;
  if ((opword & 0xf130) === 0x9100 || (opword & 0xf130) === 0xd100) return true;
  if ((opword & 0xf138) === 0xb108) return true;
  if ((opword & 0xf1f0) === 0x8100 || (opword & 0xf1f0) === 0xc100) return true;
  return (opword & 0xf1f0) === 0xc140 || (opword & 0xf1f8) === 0xc188;
};

const stepM68kAluEa = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number => {
  if ((opword & 0xf1b0) === 0x8140) return off + 4;
  const opmode = (opword >>> 6) & 7;
  if (isM68kAluRegOnlyOp(opword, opmode)) return off + 2;
  const sz: M68kSize =
    opmode === 2 || opmode === 6 || opmode === 7
      ? "long"
      : opmode === 0 || opmode === 4
        ? "byte"
        : "word";
  const ea = opword & 0x3f;
  const ext = m68kEaExtBytes(scanBytes, off + 2, ea, sz);
  if (ext === null) return off + 2;
  const nextOff = off + 2 + ext;
  if (nextOff <= scanBytes.length) {
    emitM68kAbsLong(scanBytes, off + 2, ea, onAddress);
  }
  return nextOff;
};

const stepM68kInstruction = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number => {
  const top = (opword >>> 12) & 0xf;
  if (top === 0) return stepM68kGroup0(scanBytes, off, opword, onAddress);
  if (top <= 3) return stepM68kMove(scanBytes, off, opword, onAddress);
  if (top === 4) return stepM68kGroup4(scanBytes, off, opword, onAddress);
  if (top === 5) return stepM68kGroup5(scanBytes, off, opword, onAddress);
  if (top === 6) {
    const disp8 = opword & 0xff;
    return off + (disp8 === 0 ? 4 : disp8 === 0xff ? 6 : 2);
  }
  if (top === 7 || top === 0xa || top === 0xf) return off + 2;
  if (top === 0xe) {
    if ((opword & 0xc0) !== 0xc0) return off + 2;
    const ea = opword & 0x3f;
    const prefix = (opword & 0xf8c0) >= 0xe8c0 ? 4 : 2;
    const ext = m68kEaExtBytes(scanBytes, off + prefix, ea, "word") ?? 0;
    const nextOff = off + prefix + ext;
    if (nextOff <= scanBytes.length) {
      emitM68kAbsLong(scanBytes, off + prefix, ea, onAddress);
    }
    return nextOff;
  }
  return stepM68kAluEa(scanBytes, off, opword, onAddress);
};

export function* scanM68kAbsoluteLongSteps(options: {
  readonly scanBytes: Buffer;
  readonly startOffset: number;
  readonly shouldStop: () => boolean;
  readonly onAddress: (addr: bigint) => void;
}): Generator<"step", number, void> {
  const { scanBytes, shouldStop, onAddress } = options;
  let off = options.startOffset & ~1;
  let nextYield = off + 0x4000;
  while (off + 2 <= scanBytes.length && !shouldStop()) {
    if (off >= nextYield) {
      yield "step";
      nextYield = off + 0x4000;
    }
    const opword = readUint16At(scanBytes, off, false) ?? 0;
    const nextOff = stepM68kInstruction(scanBytes, off, opword, onAddress);
    if (nextOff > scanBytes.length) break;
    off = nextOff;
  }
  return off;
}
