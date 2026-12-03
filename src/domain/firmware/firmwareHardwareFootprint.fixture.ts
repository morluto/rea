export const buildUnknownStm32Dump = (): Buffer => {
  const buf = Buffer.alloc(128, 0);
  // Cortex-M4 vector header: InitialSP = 0x20020000, Reset = 0x08000101, NMI = 0x08000121, HardFault = 0x08000125
  buf.writeUInt32LE(0x2002_0000, 0x00);
  buf.writeUInt32LE(0x0800_0101, 0x04);
  buf.writeUInt32LE(0x0800_0121, 0x08);
  buf.writeUInt32LE(0x0800_0125, 0x0c);
  // Literal pool words: RCC (0x40023800), USART1 (0x40011004), IWDG (0x40003000) + key 0x5555, MPU_CTRL (0xE000ED94), SysTick (0xE000E010), CPACR (0xE000ED88)
  buf.writeUInt32LE(0x4002_3800, 0x20);
  buf.writeUInt32LE(0x4001_1004, 0x24);
  buf.writeUInt32LE(0x4000_3000, 0x28);
  buf.writeUInt32LE(0x0000_5555, 0x2c);
  buf.writeUInt32LE(0xe000_ed94, 0x30);
  buf.writeUInt32LE(0xe000_e010, 0x34);
  buf.writeUInt32LE(0xe000_ed88, 0x38);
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
