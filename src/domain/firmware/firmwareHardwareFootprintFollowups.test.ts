import { describe, expect, it } from "vitest";
import { inspectFirmwareHardwareFootprint } from "./firmwareHardwareFootprintParser.js";

describe("firmwareHardwareFootprint RISC-V MMIO bounds and mtvec writes", () => {
  it("excludes ESP32-C3 mapped flash while keeping QEMU virt UART at 0x10000000 and ignoring mask-only CSRRS mtvec", () => {
    const espFlash = Buffer.alloc(12, 0);
    espFlash.writeUInt32LE(0x4200_0537, 0); // lui a0, 0x42000
    espFlash.writeUInt32LE(0x0005_2583, 4); // lw a1, 0(a0)
    espFlash.writeUInt32LE(0x3000_2673, 8); // csrr a2, mstatus
    const flashRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/esp32c3_flash.bin",
      artifactSha256: "c".repeat(64),
      artifactSizeBytes: espFlash.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: espFlash,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(flashRes.ok).toBe(true);
    if (flashRes.ok) {
      expect(flashRes.value.mmio_apertures).toEqual([]);
      expect(flashRes.value.active_subsystems.mmio_peripherals).toBe(false);
    }

    const qemuUart = Buffer.alloc(12, 0);
    qemuUart.writeUInt32LE(0x1000_0537, 0); // lui a0, 0x10000
    qemuUart.writeUInt32LE(0x0055_4583, 4); // lbu a1, 5(a0)
    qemuUart.writeUInt32LE(0x3000_2673, 8); // csrr a2, mstatus
    const uartRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/qemu_virt_uart.bin",
      artifactSha256: "f".repeat(64),
      artifactSizeBytes: qemuUart.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: qemuUart,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(uartRes.ok).toBe(true);
    if (uartRes.ok) {
      expect(uartRes.value.mmio_apertures).toMatchObject([
        {
          page_base_address: "0x10000000",
          region_role: "vendor_mmio_peripheral",
        },
      ]);
      expect(uartRes.value.active_subsystems.mmio_peripherals).toBe(true);
    }

    const csrsOnly = Buffer.alloc(12, 0);
    csrsOnly.writeUInt32LE(0x0010_0293, 0); // addi t0, x0, 1
    csrsOnly.writeUInt32LE(0x3052_a073, 4); // csrs mtvec, t0
    csrsOnly.writeUInt32LE(0x3040_2573, 8); // csrr a0, mie
    const csrsRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/rv_csrs_mtvec.bin",
      artifactSha256: "e".repeat(64),
      artifactSizeBytes: 64,
      architectureHint: "riscv32",
      baseAddressHint: 0n,
      scanOffset: 0,
      scanBytes: csrsOnly,
      truncatedByScanBudget: true,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(csrsRes.ok).toBe(true);
    if (csrsRes.ok) {
      expect(csrsRes.value.recommended_probes).toEqual([]);
    }
  });

  it("walks 2-byte and 3-byte Xtensa L32R streams across all supported Espressif peripheral pages", () => {
    const xtBuf = Buffer.from([
      0x00,
      0x40,
      0xf4,
      0x3f, // 0x3ff44000 literal
      0x0d,
      0xf0, // 2-byte narrow Xtensa instruction
      0x21,
      0xfe,
      0xff, // L32R at offset 6
      0x31,
      0xfd,
      0xff, // L32R at offset 9
    ]);
    const xtRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/esp32_xtensa.bin",
      artifactSha256: "d".repeat(64),
      artifactSizeBytes: xtBuf.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: xtBuf,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(xtRes.ok).toBe(true);
    if (xtRes.ok) {
      expect(xtRes.value.architecture_candidates[0]?.architecture).toBe(
        "xtensa",
      );
      expect(xtRes.value.soc_family_matches[0]?.family_id).toBe(
        "espressif_esp32_family",
      );
    }
  });
});
