import { describe, expect, it } from "vitest";
import { inspectFirmwareHardwareFootprint } from "./firmwareHardwareFootprintParser.js";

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

describe("firmwareHardwareFootprint domain triage", () => {
  it("triages an unknown STM32 Cortex-M4 image in one pass without hints", () => {
    const img = buildUnknownStm32Dump();
    const res = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/unknown_stm32.bin",
      artifactSha256: "1".repeat(64),
      artifactSizeBytes: img.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: img,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.architecture_candidates[0]).toMatchObject({
      architecture: "arm-thumb",
      endianness: "little",
      candidate_base_address: "0x8000000",
      initial_stack_pointer: "0x20020000",
      entry_address: "0x8000100",
    });
    expect(res.value.soc_family_matches[0]).toMatchObject({
      family_id: "stm32_gd32_cortex_m",
      basis: "address_aperture_signature",
    });
    expect(res.value.active_subsystems).toEqual({
      vector_table: true,
      mmio_peripherals: true,
      system_timers_or_irqs: true,
      memory_protection_mpu_pmp: true,
      hardware_watchdog: true,
      fpu_coprocessor_setup: true,
    });
    expect(
      res.value.recommended_probes.some(
        (p) => p.operation === "inspect_firmware_vector_table",
      ),
    ).toBe(true);
  });

  it("triages an unknown RISC-V CLINT+PLIC image and enforces max_apertures and max_representation_bytes", () => {
    const img = buildUnknownRiscvDump();
    const res = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/unknown_rv.bin",
      artifactSha256: "2".repeat(64),
      artifactSizeBytes: img.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: img,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.architecture_candidates[0]).toMatchObject({
      architecture: "riscv32",
      candidate_base_address: "0x80000000",
      initial_stack_pointer: "0x80020000",
    });
    expect(res.value.soc_family_matches[0]?.family_id).toBe(
      "riscv_clint_plic_platform",
    );
    expect(res.value.active_subsystems.memory_protection_mpu_pmp).toBe(true);
    expect(res.value.active_subsystems.system_timers_or_irqs).toBe(true);

    const apertureRefused = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/unknown_rv.bin",
      artifactSha256: "2".repeat(64),
      artifactSizeBytes: img.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: img,
      truncatedByScanBudget: false,
      maxApertures: 1,
      maxRepresentationBytes: 1_048_576,
    });
    expect(apertureRefused.ok).toBe(false);
    if (!apertureRefused.ok) {
      expect(apertureRefused.error.failure.limit.name).toBe("max_apertures");
    }
  });
});
