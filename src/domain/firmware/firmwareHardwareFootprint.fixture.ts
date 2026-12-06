import {
  inspectFirmwareHardwareFootprint,
  type ParseFirmwareHardwareFootprintOptions,
} from "./firmwareHardwareFootprintParser.js";

/**
 * Emit 16-bit Thumb `LDR r0, [pc, #imm]` (or 32-bit `LDR.W r0, [pc, #imm12]`)
 * instructions at `codeOffset` referencing 4-byte-aligned literal pool slots
 * written at `poolOffset`.
 */
export const writeThumbPoolLoads = (
  buf: Buffer,
  codeOffset: number,
  poolOffset: number,
  constants: readonly number[],
): void => {
  let pcOff = codeOffset;
  for (let i = 0; i < constants.length; i += 1) {
    const slotOff = poolOffset + i * 4;
    buf.writeUInt32LE(constants[i]! >>> 0, slotOff);
    const alignedPc = (pcOff + 4) & ~3;
    const dispBytes = slotOff - alignedPc;
    if (dispBytes >= 0 && (dispBytes & 3) === 0 && dispBytes <= 1020) {
      buf.writeUInt16LE(0x4800 | (dispBytes >>> 2), pcOff);
      pcOff += 2;
    } else {
      buf.writeUInt16LE(0xf8df, pcOff);
      buf.writeUInt16LE(dispBytes & 0xfff, pcOff + 2);
      pcOff += 4;
    }
  }
};

/** Pack 32-bit little-endian instruction/vector words into a zero-padded buffer. */
export const buildWordsLE = (
  words: readonly number[],
  sizeBytes = words.length * 4,
): Buffer => {
  const buf = Buffer.alloc(sizeBytes, 0);
  words.forEach((w, i) => buf.writeUInt32LE(w >>> 0, i * 4));
  return buf;
};

/** Allocate a zero-padded Cortex-M image with leading vector words `[sp, reset, nmi, hardFault]`. */
export const buildCortexMImage = (spec: {
  readonly size: number;
  readonly sp: number;
  readonly reset: number;
  readonly nmi?: number;
  readonly hardFault?: number;
  readonly extraSlotCount?: number;
  readonly extraSlotHandler?: number;
}): Buffer => {
  const buf = Buffer.alloc(spec.size, 0);
  buf.writeUInt32LE(spec.sp >>> 0, 0x00);
  buf.writeUInt32LE(spec.reset >>> 0, 0x04);
  if (spec.nmi !== undefined) buf.writeUInt32LE(spec.nmi >>> 0, 0x08);
  if (spec.hardFault !== undefined) {
    buf.writeUInt32LE(spec.hardFault >>> 0, 0x0c);
  }
  if (
    spec.extraSlotCount !== undefined &&
    spec.extraSlotHandler !== undefined
  ) {
    for (let i = 2; i < spec.extraSlotCount; i += 1) {
      buf.writeUInt32LE(spec.extraSlotHandler >>> 0, i * 4);
    }
  }
  return buf;
};

/** Allocate a zero-padded M68k image with big-endian leading vector slots. */
export const buildM68kImage = (spec: {
  readonly size: number;
  readonly ssp: number;
  readonly reset: number;
  readonly busError?: number;
  readonly addressError?: number;
  readonly fillSlotCount?: number;
  readonly fillHandler?: number;
}): Buffer => {
  const buf = Buffer.alloc(spec.size, 0);
  buf.writeUInt32BE(spec.ssp >>> 0, 0);
  buf.writeUInt32BE(spec.reset >>> 0, 4);
  if (spec.fillSlotCount !== undefined && spec.fillHandler !== undefined) {
    for (let v = 2; v < spec.fillSlotCount; v += 1) {
      buf.writeUInt32BE(spec.fillHandler >>> 0, v * 4);
    }
  }
  if (spec.busError !== undefined) buf.writeUInt32BE(spec.busError >>> 0, 8);
  if (spec.addressError !== undefined) {
    buf.writeUInt32BE(spec.addressError >>> 0, 12);
  }
  return buf;
};

/** Invoke `inspectFirmwareHardwareFootprint` with common test defaults for a buffer slice. */
export const inspectFootprintSlice = (
  scanBytes: Buffer,
  overrides: Partial<
    Omit<ParseFirmwareHardwareFootprintOptions, "scanBytes">
  > = {},
) =>
  inspectFirmwareHardwareFootprint({
    artifactPath: "/fw/test.bin",
    artifactSha256: "1".repeat(64),
    artifactSizeBytes: scanBytes.length,
    architectureHint: null,
    baseAddressHint: null,
    scanOffset: 0,
    scanBytes,
    truncatedByScanBudget: false,
    maxApertures: 64,
    maxRepresentationBytes: 1_048_576,
    ...overrides,
  });

export const buildUnknownStm32Dump = (): Buffer => {
  const buf = buildCortexMImage({
    size: 128,
    sp: 0x2002_0000,
    reset: 0x0800_0101,
    nmi: 0x0800_0121,
    hardFault: 0x0800_0125,
  });
  // Thumb literal-pool loads referencing RCC, USART1, IWDG, MPU_CTRL, SysTick, and CPACR
  writeThumbPoolLoads(
    buf,
    0x10,
    0x24,
    [
      0x4002_3800, 0x4001_1004, 0x4000_3000, 0x0000_5555, 0xe000_ed94,
      0xe000_e010, 0xe000_ed88,
    ],
  );
  return buf;
};

export const buildUnknownRiscvDump = (): Buffer =>
  buildWordsLE([
    0x8002_0137, // LUI sp(x2), 0x80020
    0x0001_0113, // ADDI sp, sp, 0
    0x8000_02b7, // LUI t0(x5), 0x80000
    0x3052_9073, // CSRRW x0, mtvec(0x305), t0
    0x3a02_9073, // CSRRW x0, pmpcfg0(0x3a0), t0
    0x0200_4337, // LUI t1(x6), 0x02004 (CLINT mtimecmp)
    0x0003_2383, // LW t2, 0(t1)
    0x0c00_0437, // LUI s0(x8), 0x0c000 (PLIC)
    0x0044_2023, // SW x4, 0(s0)
  ]);
