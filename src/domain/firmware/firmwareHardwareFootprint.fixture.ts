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

export const buildUnknownStm32Dump = (): Buffer => {
  const buf = Buffer.alloc(128, 0);
  // Cortex-M4 vector header: InitialSP = 0x20020000, Reset = 0x08000101, NMI = 0x08000121, HardFault = 0x08000125
  buf.writeUInt32LE(0x2002_0000, 0x00);
  buf.writeUInt32LE(0x0800_0101, 0x04);
  buf.writeUInt32LE(0x0800_0121, 0x08);
  buf.writeUInt32LE(0x0800_0125, 0x0c);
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

export const buildUnknownRiscvDump = (): Buffer => {
  const insns = [
    0x8002_0137, // LUI sp(x2), 0x80020
    0x0001_0113, // ADDI sp, sp, 0
    0x8000_02b7, // LUI t0(x5), 0x80000
    0x3052_9073, // CSRRW x0, mtvec(0x305), t0
    0x3a02_9073, // CSRRW x0, pmpcfg0(0x3a0), t0
    0x0200_4337, // LUI t1(x6), 0x02004 (CLINT mtimecmp)
    0x0003_2383, // LW t2, 0(t1)
    0x0c00_0437, // LUI s0(x8), 0x0c000 (PLIC)
    0x0044_2023, // SW x4, 0(s0)
  ];
  const buf = Buffer.alloc(insns.length * 4);
  insns.forEach((w, i) => buf.writeUInt32LE(w >>> 0, i * 4));
  return buf;
};
