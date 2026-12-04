import { describe, expect, it } from "vitest";
import { writeThumbPoolLoads } from "./firmwareHardwareFootprint.fixture.js";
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
      0x36,
      0x01, // L32R at >128 KiB negative displacement (offset16 = 0x0136, bit 15 = 0)
      0x31,
      0xfd,
      0xff, // L32R at near negative displacement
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

describe("firmwareHardwareFootprint M68k endianness and header-derived flash ranges", () => {
  it("reads big-endian literal words on M68k and excludes vector-derived NXP 0x60000000 flash pointers from Xtensa discovery", () => {
    // 1) M68k big-endian vector table: SSP=0x00100000, Reset=0x00000440 (in-image if size=0x1000, BE).
    // Reading 0x00000440 little-endian would misinterpret it as 0x40040000 peripheral MMIO!
    const m68k = Buffer.alloc(0x500, 0);
    m68k.writeUInt32BE(0x0010_0000, 0); // Initial SSP
    m68k.writeUInt32BE(0x0000_0440, 4); // Reset PC (big-endian; LE would be 0x40040000!)
    for (let v = 2; v < 8; v += 1) {
      m68k.writeUInt32BE(0x0000_0480, v * 4);
    }
    m68k.writeUInt16BE(0x4ab9, 0x440); // tst.l ($40001008).l
    m68k.writeUInt32BE(0x4000_1008, 0x442); // ColdFire IPSBAR peripheral address (big-endian)
    m68k.writeUInt16BE(0x4e75, 0x446); // rts (0x4e75_4e71 must NOT become 0x4e754000!)
    m68k.writeUInt16BE(0x4e71, 0x448); // nop
    const m68kRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/m68k_boot.bin",
      artifactSha256: "7".repeat(64),
      artifactSizeBytes: m68k.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: m68k,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(m68kRes.ok).toBe(true);
    if (m68kRes.ok) {
      expect(m68kRes.value.architecture_candidates[0]).toMatchObject({
        architecture: "m68k",
        endianness: "big",
      });
      expect(m68kRes.value.mmio_apertures).toEqual([
        expect.objectContaining({
          page_base_address: "0x40001000",
          distinct_offsets: ["0x8"],
          region_role: "vendor_mmio_peripheral",
        }),
      ]);
      expect(m68kRes.value.active_subsystems.mmio_peripherals).toBe(true);
    }

    // 2) NXP i.MX RT Cortex-M7 XIP flash at 0x60000000 with unused NMI (0), 12 Thumb movs r0,#1 (0x2001 LE -> 0x01 0x20),
    // and NXP CCM/IOMUXC peripheral pointer 0x400d8000.
    const imxrt = Buffer.alloc(0x200, 0);
    imxrt.writeUInt32LE(0x2020_8000, 0); // SP in OCRAM
    imxrt.writeUInt32LE(0x6000_0101, 4); // Reset_Handler in FlexSPI XIP flash
    imxrt.writeUInt32LE(0x0000_0000, 8); // Unused NMI
    imxrt.writeUInt32LE(0x6000_0121, 12); // HardFault_Handler
    for (let i = 0; i < 12; i += 1) {
      imxrt.writeUInt16LE(0x2001, 0x100 + i * 2); // Thumb: movs r0, #1
    }
    writeThumbPoolLoads(imxrt, 0x120, 0x140, [0x400d_8000]);

    const imxRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/imxrt1060.bin",
      artifactSha256: "8".repeat(64),
      artifactSizeBytes: imxrt.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: imxrt,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(imxRes.ok).toBe(true);
    if (imxRes.ok) {
      expect(imxRes.value.architecture_candidates[0]).toMatchObject({
        architecture: "arm-thumb",
        candidate_base_address: "0x60000000",
      });
      expect(imxRes.value.mmio_apertures).toMatchObject([
        {
          page_base_address: "0x400d8000",
          region_role: "vendor_mmio_peripheral",
        },
      ]);
      expect(imxRes.value.soc_family_matches[0]?.family_id).toBe(
        "nxp_imxrt_kinetis",
      );
    }
  });
});

describe("firmwareHardwareFootprint ISA instruction-vs-MMIO disambiguation and RVC sp offsets", () => {
  it("keeps Cortex-M header priority over accidental RISC-V CSR patterns and separates nRF52 SPI from WDT", () => {
    // 3) Thumb `73 70 40 30` (`strb r3,[r6,#1]; adds r0,#64`) repeated in an NXP image with unused NMI
    // must NOT outscore the Cortex-M header or drop NXP peripheral `0x400d8000`.
    const thumbVsRv = Buffer.alloc(0x180, 0);
    thumbVsRv.writeUInt32LE(0x2020_8000, 0); // SP
    thumbVsRv.writeUInt32LE(0x6000_0101, 4); // Reset_Handler
    thumbVsRv.writeUInt32LE(0x0000_0000, 8); // Unused NMI (header score 86)
    thumbVsRv.writeUInt32LE(0x6000_0121, 12); // HardFault_Handler
    for (let i = 0; i < 6; i += 1) {
      thumbVsRv.writeUInt32LE(0x3040_7073, 0x100 + i * 4);
    }
    writeThumbPoolLoads(thumbVsRv, 0x120, 0x140, [0x400d_8000]);
    const thumbRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/nxp_thumb_73704030.bin",
      artifactSha256: "9".repeat(64),
      artifactSizeBytes: thumbVsRv.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: thumbVsRv,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(thumbRes.ok).toBe(true);
    if (thumbRes.ok) {
      expect(thumbRes.value.architecture_candidates[0]?.architecture).toBe(
        "arm-thumb",
      );
      expect(thumbRes.value.soc_family_matches[0]?.family_id).toBe(
        "nxp_imxrt_kinetis",
      );
    }

    // 4) Nordic nRF52 SPI0/TWI0 at 0x40003000 must NOT set hardware_watchdog; nRF52 WDT at 0x40010000 DOES.
    const nrfSpi = Buffer.alloc(0x80, 0);
    nrfSpi.writeUInt32LE(0x2001_0000, 0); // SP
    nrfSpi.writeUInt32LE(0x0000_0021, 4); // Reset_Handler at 0x00000000 flash
    writeThumbPoolLoads(
      nrfSpi,
      0x20,
      0x40,
      [0x1000_0060, 0x4001_e504, 0x4000_3500],
    );
    const nrfSpiRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/nrf52_spi.bin",
      artifactSha256: "a".repeat(64),
      artifactSizeBytes: nrfSpi.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: nrfSpi,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(nrfSpiRes.ok).toBe(true);
    if (nrfSpiRes.ok) {
      expect(nrfSpiRes.value.soc_family_matches[0]?.family_id).toBe(
        "nordic_nrf5x",
      );
      expect(nrfSpiRes.value.active_subsystems.hardware_watchdog).toBe(false);
    }

    writeThumbPoolLoads(
      nrfSpi,
      0x20,
      0x40,
      [0x1000_0060, 0x4001_e504, 0x4000_3500, 0x4001_0500],
    );
    const nrfWdtRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/nrf52_wdt.bin",
      artifactSha256: "b".repeat(64),
      artifactSizeBytes: nrfSpi.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: nrfSpi,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(nrfWdtRes.ok).toBe(true);
    if (nrfWdtRes.ok) {
      expect(nrfWdtRes.value.active_subsystems.hardware_watchdog).toBe(true);
    }
  });

  it("ignores RISC-V small li constants as MMIO and tracks compressed sp adjustments after lui sp", () => {
    //    and compressed `lui sp, 0x80020; c.addi sp, -16` / `c.addi16sp sp, -16` must report 0x8001fff0.
    const rvLiAndCAddi = Buffer.alloc(16, 0);
    rvLiAndCAddi.writeUInt32LE(0x8002_0137, 0); // lui sp, 0x80020
    rvLiAndCAddi.writeUInt16LE(0x1141, 4); // c.addi sp, -16 -> 0x8001fff0
    rvLiAndCAddi.writeUInt16LE(0x0001, 6); // c.nop
    rvLiAndCAddi.writeUInt32LE(0x4000_0513, 8); // li a0, 1024 (NOT 0x40000000 MMIO!)
    rvLiAndCAddi.writeUInt32LE(0x3040_2573, 12); // csrr a0, mie
    const rvLiRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/rv_li_caddi.bin",
      artifactSha256: "c".repeat(64),
      artifactSizeBytes: rvLiAndCAddi.length,
      architectureHint: "riscv32",
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: rvLiAndCAddi,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(rvLiRes.ok).toBe(true);
    if (rvLiRes.ok) {
      expect(rvLiRes.value.mmio_apertures).toEqual([]);
      expect(rvLiRes.value.active_subsystems.mmio_peripherals).toBe(false);
      expect(
        rvLiRes.value.architecture_candidates[0]?.initial_stack_pointer,
      ).toBe("0x8001fff0");
    }

    rvLiAndCAddi.writeUInt16LE(0x717d, 4); // c.addi16sp sp, -16 -> 0x8001fff0
    const rvAddi16SpRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/rv_caddi16sp.bin",
      artifactSha256: "d".repeat(64),
      artifactSizeBytes: rvLiAndCAddi.length,
      architectureHint: "riscv32",
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: rvLiAndCAddi,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(rvAddi16SpRes.ok).toBe(true);
    if (rvAddi16SpRes.ok) {
      expect(
        rvAddi16SpRes.value.architecture_candidates[0]?.initial_stack_pointer,
      ).toBe("0x8001fff0");
    }
  });
});
