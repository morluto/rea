import { readUint16At, readUint32At } from "../binaryContainer.js";
import { M68K_MAX_ARCHITECTURAL_VECTORS } from "./firmwareM68kVector.js";

const M68K_MAX_VECTOR_TABLE_BYTES = M68K_MAX_ARCHITECTURAL_VECTORS * 4;

export interface M68kVectorLayout {
  readonly vectorTableBytes: number;
  readonly codeStartOffset: number;
  readonly skipCodeScan: boolean;
}

export interface NonRiscvScanResult {
  readonly examinedBytes: number;
  readonly endOffset: number;
  readonly unexaminedGap: {
    readonly start: number;
    readonly end: number;
  } | null;
  readonly outOfImagePoolTargets?: number;
}

interface M68kVectorBounds {
  readonly baseAddress: bigint | null;
  readonly imageEnd: bigint | null;
  readonly resetWord: number;
}

const m68kTargetOffsetInTable = (
  word: number,
  slotIndex: number,
  baseAddress: bigint | null,
): number | null => {
  if (baseAddress === null || (word & 1) !== 0) return null;
  const rel = BigInt(word) - baseAddress;
  const minAfterSlot = BigInt((slotIndex + 1) * 4);
  return rel >= minAfterSlot && rel < BigInt(M68K_MAX_VECTOR_TABLE_BYTES)
    ? Number(rel)
    : null;
};

const isPlausibleM68kVectorTarget = (
  word: number,
  slotIndex: number,
  bounds: M68kVectorBounds,
): boolean => {
  if (word < 8 || (word & 1) !== 0 || word === 0xffff_ffff) return false;
  const minAfterSlot = BigInt((slotIndex + 1) * 4);
  if (bounds.baseAddress !== null) {
    const addr = BigInt(word);
    if (
      addr >= bounds.baseAddress &&
      addr < bounds.baseAddress + minAfterSlot
    ) {
      return false;
    }
    if (
      bounds.imageEnd !== null &&
      addr >= bounds.baseAddress + minAfterSlot &&
      addr < bounds.imageEnd
    ) {
      return true;
    }
  }
  return ((word ^ bounds.resetWord) & 0xfff0_0000) === 0;
};

const hasLaterActiveM68kVector = (
  scanBytes: Buffer,
  afterSlot: number,
  codeLimitBytes: number,
  bounds: M68kVectorBounds,
): boolean => {
  for (let j = afterSlot + 1; (j + 1) * 4 <= codeLimitBytes; j += 1) {
    const w = readUint32At(scanBytes, j * 4, false) ?? 0;
    if (isPlausibleM68kVectorTarget(w, j, bounds)) return true;
  }
  return false;
};

const walkM68kVectorSlots = (
  scanBytes: Buffer,
  initialCodeLimit: number,
  bounds: M68kVectorBounds,
): {
  readonly vectorTableBytes: number;
  readonly codeLimitBytes: number;
  readonly stoppedAtNonVector: boolean;
} => {
  let codeLimitBytes = initialCodeLimit;
  let slot = 2;
  let stoppedAtNonVector = false;
  while ((slot + 1) * 4 <= codeLimitBytes) {
    const word = readUint32At(scanBytes, slot * 4, false) ?? 0;
    if (word !== 0 && word !== 0xffff_ffff) {
      if (isPlausibleM68kVectorTarget(word, slot, bounds)) {
        const rel = m68kTargetOffsetInTable(word, slot, bounds.baseAddress);
        if (rel !== null && rel < codeLimitBytes) codeLimitBytes = rel;
        if ((slot + 1) * 4 > codeLimitBytes) break;
      } else if (
        !hasLaterActiveM68kVector(scanBytes, slot, codeLimitBytes, bounds)
      ) {
        stoppedAtNonVector = true;
        break;
      }
    }
    slot += 1;
  }
  return { vectorTableBytes: slot * 4, codeLimitBytes, stoppedAtNonVector };
};

export const measureM68kVectorLayout = (options: {
  readonly scanBytes: Buffer;
  readonly baseAddress: bigint | null;
  readonly artifactSizeBytes: number;
  readonly hasVectorHeader: boolean;
}): M68kVectorLayout => {
  const { scanBytes, baseAddress, artifactSizeBytes, hasVectorHeader } =
    options;
  if (!hasVectorHeader || scanBytes.length < 8) {
    return { vectorTableBytes: 0, codeStartOffset: 0, skipCodeScan: false };
  }
  const resetWord = readUint32At(scanBytes, 4, false) ?? 0;
  const resetRel = m68kTargetOffsetInTable(resetWord, 1, baseAddress);
  const initialLimit = Math.min(
    M68K_MAX_VECTOR_TABLE_BYTES,
    scanBytes.length,
    resetRel ?? M68K_MAX_VECTOR_TABLE_BYTES,
  );
  const { vectorTableBytes, codeLimitBytes, stoppedAtNonVector } =
    walkM68kVectorSlots(scanBytes, initialLimit, {
      baseAddress,
      imageEnd:
        baseAddress !== null && artifactSizeBytes > 0
          ? baseAddress + BigInt(artifactSizeBytes)
          : null,
      resetWord,
    });
  if (stoppedAtNonVector) {
    return {
      vectorTableBytes,
      codeStartOffset: vectorTableBytes,
      skipCodeScan: false,
    };
  }
  if (
    codeLimitBytes < scanBytes.length &&
    codeLimitBytes > vectorTableBytes &&
    codeLimitBytes < vectorTableBytes + 4
  ) {
    return {
      vectorTableBytes,
      codeStartOffset: codeLimitBytes,
      skipCodeScan: false,
    };
  }
  const skipCodeScan =
    artifactSizeBytes > scanBytes.length &&
    codeLimitBytes === scanBytes.length &&
    vectorTableBytes < M68K_MAX_VECTOR_TABLE_BYTES &&
    scanBytes.length > vectorTableBytes;
  return { vectorTableBytes, codeStartOffset: vectorTableBytes, skipCodeScan };
};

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

const allowsM68kImmToStatus = (opword: number, sz: number): boolean => {
  const hi = opword & 0xff00;
  return sz <= 1 && (hi === 0x0000 || hi === 0x0200 || hi === 0x0a00);
};

const stepM68kGroup0Extended = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number | null => {
  const hi = opword & 0xff00;
  const sz = (opword >>> 6) & 3;
  const ea = opword & 0x3f;
  // 68010+ MOVES.<b|w|l> Rn,<ea> / <ea>,Rn: opword + 2-byte ext word + <ea>
  if (hi === 0x0e00 && sz <= 2) {
    if (ea === 0x3c) return off + 2;
    const sizeCode: M68kSize = sz === 2 ? "long" : sz === 1 ? "word" : "byte";
    const ext = m68kEaExtBytes(scanBytes, off + 4, ea, sizeCode);
    return ext === null
      ? off + 2
      : emitCompleteEa(scanBytes, off + 4, ext, { ea, onAddress });
  }
  if (sz !== 3) return null;
  // 68020 RTM Rn (0x06c0..0x06cf): 2 bytes; CALLM #imm,<ea> (0x06d0..0x06ff): 2-byte ext + <ea>
  if (hi === 0x0600) {
    if ((opword & 0xfff0) === 0x06c0) return off + 2;
    if (ea === 0x3c) return off + 2;
    const ext = m68kEaExtBytes(scanBytes, off + 4, ea, "long");
    return ext === null
      ? off + 2
      : emitCompleteEa(scanBytes, off + 4, ext, { ea, onAddress });
  }
  // 68020+ CAS2.<w|l> (0x0cfc / 0x0efc): opword + two 2-byte extension words = 6 bytes
  if (opword === 0x0cfc || opword === 0x0efc) return off + 6;
  // 68020+ CMP2/CHK2 (0x00c0/0x02c0/0x04c0) and CAS (0x0ac0/0x0cc0/0x0ec0): 2-byte ext + <ea>
  if (
    hi === 0x0000 ||
    hi === 0x0200 ||
    hi === 0x0400 ||
    hi === 0x0a00 ||
    hi === 0x0c00 ||
    hi === 0x0e00
  ) {
    if (ea === 0x3c) return off + 2;
    const sizeCode: M68kSize =
      hi === 0x0400 || hi === 0x0e00
        ? "long"
        : hi === 0x0200 || hi === 0x0c00
          ? "word"
          : "byte";
    const ext = m68kEaExtBytes(scanBytes, off + 4, ea, sizeCode);
    return ext === null
      ? off + 2
      : emitCompleteEa(scanBytes, off + 4, ext, { ea, onAddress });
  }
  return null;
};

const stepM68kGroup0 = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number => {
  if ((opword & 0xf138) === 0x0108) return off + 4;
  const ea = opword & 0x3f;
  if ((opword & 0x0100) !== 0) {
    if (ea === 0x3c && (opword & 0x00c0) !== 0) return off + 2;
    const ext = m68kEaExtBytes(scanBytes, off + 2, ea, "byte") ?? 0;
    return emitCompleteEa(scanBytes, off + 2, ext, { ea, onAddress });
  }
  if ((opword & 0xff00) === 0x0800) {
    if (ea === 0x3c) return off + 2;
    const ext = m68kEaExtBytes(scanBytes, off + 4, ea, "byte");
    return ext === null
      ? off + 2
      : emitCompleteEa(scanBytes, off + 4, ext, { ea, onAddress });
  }
  const extended = stepM68kGroup0Extended(scanBytes, off, opword, onAddress);
  if (extended !== null) return extended;
  const sz = (opword >>> 6) & 3;
  if (!M68K_IMM_OP_HIGH_BYTES.has(opword & 0xff00) || sz > 2) return off + 2;
  const immBytes = sz === 2 ? 4 : 2;
  if (ea === 0x3c) {
    return allowsM68kImmToStatus(opword, sz) ? off + 2 + immBytes : off + 2;
  }
  const sizeCode: M68kSize = sz === 2 ? "long" : sz === 1 ? "word" : "byte";
  const ext = m68kEaExtBytes(scanBytes, off + 2 + immBytes, ea, sizeCode);
  return ext === null
    ? off + 2
    : emitCompleteEa(scanBytes, off + 2 + immBytes, ext, { ea, onAddress });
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

const allowsM68kGroup4Immediate = (opword: number, szBits: number): boolean =>
  opword === 0x44fc ||
  opword === 0x46fc ||
  ((opword & 0xff00) === 0x4a00 && szBits <= 2);

const stepM68kGroup4ChkOrLea = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number => {
  const kind = opword & 0xf1c0;
  const ea = opword & 0x3f;
  if (kind !== 0x4100 && kind !== 0x4180 && kind !== 0x41c0) return off + 2;
  if (kind === 0x41c0 && ea === 0x3c) return off + 2;
  const sz: M68kSize = kind === 0x4180 ? "word" : "long";
  const ext = m68kEaExtBytes(scanBytes, off + 2, ea, sz);
  return ext === null
    ? off + 2
    : emitCompleteEa(scanBytes, off + 2, ext, { ea, onAddress });
};

const stepM68kMullDivl = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number => {
  const ea = opword & 0x3f;
  if (ea >>> 3 === 1) return off + 2;
  const ext = m68kEaExtBytes(scanBytes, off + 4, ea, "long");
  return ext === null
    ? off + 2
    : emitCompleteEa(scanBytes, off + 4, ext, { ea, onAddress });
};

const stepM68kMovem = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number => {
  const ea = opword & 0x3f;
  const mode = ea >>> 3;
  const memToReg = (opword & 0x0400) !== 0;
  if (mode <= 1 || ea === 0x3c) return off + 2;
  if (memToReg ? mode === 4 : mode === 3 || ea === 0x3a || ea === 0x3b) {
    return off + 2;
  }
  const sz: M68kSize = (opword & 0x0040) !== 0 ? "long" : "word";
  const ext = m68kEaExtBytes(scanBytes, off + 4, ea, sz);
  return ext === null
    ? off + 2
    : emitCompleteEa(scanBytes, off + 4, ext, { ea, onAddress });
};

const m68kGroup4FixedBytes = (opword: number): number | null => {
  if ((opword & 0xfff8) === 0x4808) return 6;
  if (
    (opword & 0xfff8) === 0x4e50 ||
    opword === 0x4e72 ||
    opword === 0x4e74 ||
    (opword & 0xfffe) === 0x4e7a
  ) {
    return 4;
  }
  if (
    opword === 0x4afc ||
    opword === 0x4afa ||
    ((opword & 0xfff0) >= 0x4e40 && (opword & 0xfff0) <= 0x4e70)
  ) {
    return 2;
  }
  return null;
};

const stepM68kGroup4 = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number => {
  const fixed = m68kGroup4FixedBytes(opword);
  if (fixed !== null) return off + fixed;
  if ((opword & 0x0100) !== 0) {
    return stepM68kGroup4ChkOrLea(scanBytes, off, opword, onAddress);
  }
  if ((opword & 0xff80) === 0x4c00) {
    return stepM68kMullDivl(scanBytes, off, opword, onAddress);
  }
  if ((opword & 0xfb80) === 0x4880) {
    return stepM68kMovem(scanBytes, off, opword, onAddress);
  }
  const ea = opword & 0x3f;
  if ((opword & 0xff80) === 0x4e80) {
    return ea === 0x3c
      ? off + 2
      : off + 2 + (m68kEaExtBytes(scanBytes, off + 2, ea, "long") ?? 0);
  }
  const szBits = (opword >>> 6) & 3;
  if (ea === 0x3c && !allowsM68kGroup4Immediate(opword, szBits)) return off + 2;
  const sz: M68kSize = szBits === 2 ? "long" : szBits === 0 ? "byte" : "word";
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
  const ea = opword & 0x3f;
  if (ea === 0x3c) return off + 2;
  const szBits = (opword >>> 6) & 3;
  const sz: M68kSize = szBits === 2 ? "long" : szBits === 1 ? "word" : "byte";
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

const m68kAluOperandSize = (top: number, opmode: number): M68kSize => {
  if (opmode === 0 || opmode === 4) return "byte";
  if (opmode === 2 || opmode === 6) return "long";
  return opmode === 7 && top !== 8 && top !== 0xc ? "long" : "word";
};

const stepM68kAluEa = (
  scanBytes: Buffer,
  off: number,
  opword: number,
  onAddress: (addr: bigint) => void,
): number => {
  if ((opword & 0xf1f0) === 0x8140 || (opword & 0xf1f0) === 0x8180) {
    return off + 4;
  }
  const opmode = (opword >>> 6) & 7;
  if (isM68kAluRegOnlyOp(opword, opmode)) return off + 2;
  const ea = opword & 0x3f;
  if (opmode >= 4 && opmode <= 6 && ea === 0x3c) return off + 2;
  const sz = m68kAluOperandSize((opword >>> 12) & 0xf, opmode);
  const ext = m68kEaExtBytes(scanBytes, off + 2, ea, sz);
  return ext === null
    ? off + 2
    : emitCompleteEa(scanBytes, off + 2, ext, { ea, onAddress });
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
    const ea = opword & 0x3f;
    if ((opword & 0xc0) !== 0xc0 || ea === 0x3c) return off + 2;
    const prefix = (opword & 0xf8c0) >= 0xe8c0 ? 4 : 2;
    const ext = m68kEaExtBytes(scanBytes, off + prefix, ea, "word") ?? 0;
    return emitCompleteEa(scanBytes, off + prefix, ext, { ea, onAddress });
  }
  return stepM68kAluEa(scanBytes, off, opword, onAddress);
};

export function* scanM68kAbsoluteLongSteps(options: {
  readonly scanBytes: Buffer;
  readonly layout: M68kVectorLayout;
  readonly shouldStop: () => boolean;
  readonly onAddress: (addr: bigint) => void;
}): Generator<"step", NonRiscvScanResult, void> {
  const { scanBytes, layout, shouldStop, onAddress } = options;
  if (layout.skipCodeScan) {
    return {
      examinedBytes: layout.vectorTableBytes,
      endOffset: layout.vectorTableBytes,
      unexaminedGap: null,
    };
  }
  const startOff = Math.min(layout.codeStartOffset & ~1, scanBytes.length);
  let off = startOff;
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
  return {
    examinedBytes: layout.vectorTableBytes + (off - startOff),
    endOffset: off,
    unexaminedGap:
      startOff > layout.vectorTableBytes
        ? { start: layout.vectorTableBytes, end: startOff }
        : null,
  };
}
