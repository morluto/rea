import { describe, expect, it } from "vitest";
import {
  buildCortexMImage,
  buildM68kImage,
  buildWordsLE,
  inspectFootprintSlice,
  writeThumbPoolLoads,
} from "./firmwareHardwareFootprint.fixture.js";
import {
  DEFAULT_FOOTPRINT_MAX_APERTURES,
  DEFAULT_FOOTPRINT_MAX_REPRESENTATION_BYTES,
} from "./firmwareHardwareFootprint.js";
import { inspectFirmwareHardwareFootprintSteps } from "./firmwareHardwareFootprintParser.js";
import { inspectFirmwareMmioInputSchema } from "./firmwareMmio.js";
import { disassembleSplitImmediateStreamSteps } from "./firmwareMmioSynthesisDecoders.js";

describe("firmwareHardwareFootprint RISC-V MMIO bounds and mtvec writes", () => {
  it("excludes ESP32-C3 mapped flash while keeping QEMU virt UART at 0x10000000 and ignoring mask-only CSRRS mtvec", () => {
    const espFlash = buildWordsLE([
      0x4200_0537, // lui a0, 0x42000
      0x0005_2583, // lw a1, 0(a0)
      0x3000_2673, // csrr a2, mstatus
    ]);
    const flashRes = inspectFootprintSlice(espFlash, {
      artifactPath: "/fw/esp32c3_flash.bin",
      artifactSha256: "c".repeat(64),
    });
    expect(flashRes.ok).toBe(true);
    if (flashRes.ok) {
      expect(flashRes.value.mmio_apertures).toEqual([]);
      expect(flashRes.value.active_subsystems.mmio_peripherals).toBe(false);
    }

    const qemuUart = buildWordsLE([
      0x1000_0537, // lui a0, 0x10000
      0x0055_4583, // lbu a1, 5(a0)
      0x3000_2673, // csrr a2, mstatus
    ]);
    const uartRes = inspectFootprintSlice(qemuUart, {
      artifactPath: "/fw/qemu_virt_uart.bin",
      artifactSha256: "f".repeat(64),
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

    const csrsOnly = buildWordsLE([
      0x0010_0293, // addi t0, x0, 1
      0x3052_a073, // csrs mtvec, t0
      0x3040_2573, // csrr a0, mie
    ]);
    const csrsRes = inspectFootprintSlice(csrsOnly, {
      artifactPath: "/fw/rv_csrs_mtvec.bin",
      artifactSha256: "e".repeat(64),
      artifactSizeBytes: 64,
      architectureHint: "riscv32",
      baseAddressHint: 0n,
      truncatedByScanBudget: true,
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
    const xtRes = inspectFootprintSlice(xtBuf, {
      artifactPath: "/fw/esp32_xtensa.bin",
      artifactSha256: "d".repeat(64),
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
    const m68k = buildM68kImage({
      size: 0x500,
      ssp: 0x0010_0000,
      reset: 0x0000_0440,
      fillSlotCount: 8,
      fillHandler: 0x0000_0480,
    });
    m68k.writeUInt16BE(0x4ab9, 0x440); // tst.l ($40001008).l
    m68k.writeUInt32BE(0x4000_1008, 0x442); // ColdFire IPSBAR peripheral address (big-endian)
    m68k.writeUInt16BE(0x4e75, 0x446); // rts (0x4e75_4e71 must NOT become 0x4e754000!)
    m68k.writeUInt16BE(0x4e71, 0x448); // nop
    const m68kRes = inspectFootprintSlice(m68k, {
      artifactPath: "/fw/m68k_boot.bin",
      artifactSha256: "7".repeat(64),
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
    const imxrt = buildCortexMImage({
      size: 0x200,
      sp: 0x2020_8000,
      reset: 0x6000_0101,
      nmi: 0x0000_0000,
      hardFault: 0x6000_0121,
    });
    for (let i = 0; i < 12; i += 1) {
      imxrt.writeUInt16LE(0x2001, 0x100 + i * 2); // Thumb: movs r0, #1
    }
    writeThumbPoolLoads(imxrt, 0x120, 0x140, [0x400d_8000]);

    const imxRes = inspectFootprintSlice(imxrt, {
      artifactPath: "/fw/imxrt1060.bin",
      artifactSha256: "8".repeat(64),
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
    const thumbVsRv = buildCortexMImage({
      size: 0x180,
      sp: 0x2020_8000,
      reset: 0x6000_0101,
      nmi: 0x0000_0000,
      hardFault: 0x6000_0121,
    });
    for (let i = 0; i < 6; i += 1) {
      thumbVsRv.writeUInt32LE(0x3040_7073, 0x100 + i * 4);
    }
    writeThumbPoolLoads(thumbVsRv, 0x120, 0x140, [0x400d_8000]);
    const thumbRes = inspectFootprintSlice(thumbVsRv, {
      artifactPath: "/fw/nxp_thumb_73704030.bin",
      artifactSha256: "9".repeat(64),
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
    const nrfSpi = buildCortexMImage({
      size: 0x80,
      sp: 0x2001_0000,
      reset: 0x0000_0021,
    });
    writeThumbPoolLoads(
      nrfSpi,
      0x20,
      0x40,
      [0x1000_0060, 0x4001_e504, 0x4000_3500],
    );
    const nrfSpiRes = inspectFootprintSlice(nrfSpi, {
      artifactPath: "/fw/nrf52_spi.bin",
      artifactSha256: "a".repeat(64),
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
    const nrfWdtRes = inspectFootprintSlice(nrfSpi, {
      artifactPath: "/fw/nrf52_wdt.bin",
      artifactSha256: "b".repeat(64),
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
    const rvLiRes = inspectFootprintSlice(rvLiAndCAddi, {
      artifactPath: "/fw/rv_li_caddi.bin",
      artifactSha256: "c".repeat(64),
      architectureHint: "riscv32",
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
    const rvAddi16SpRes = inspectFootprintSlice(rvLiAndCAddi, {
      artifactPath: "/fw/rv_caddi16sp.bin",
      artifactSha256: "d".repeat(64),
      architectureHint: "riscv32",
    });
    expect(rvAddi16SpRes.ok).toBe(true);
    if (rvAddi16SpRes.ok) {
      expect(
        rvAddi16SpRes.value.architecture_candidates[0]?.initial_stack_pointer,
      ).toBe("0x8001fff0");
    }
  });
});

describe("firmwareHardwareFootprint ARM MOVW register overwrites and M68k extension-word skipping", () => {
  it("clears overwritten ARM MOVW registers before MOVT and skips M68k immediate extension words", () => {
    // A32: movw r0, #0x1000; mov r0, #0; movt r0, #0x4000 -> 0x40000000 (NOT stale 0x40001000!)
    //      movw r1, #0x2000; add r1, r1, #4; movt r1, #0x4001 -> cleared, NOT 0x40012000!
    const a32 = buildWordsLE([
      0xe301_0000, // movw r0, #0x1000
      0xe3a0_0000, // mov r0, #0
      0xe344_0000, // movt r0, #0x4000 -> 0x40000000
      0xe302_1000, // movw r1, #0x2000
      0xe281_1004, // add r1, r1, #4 -> clears r1
      0xe344_1001, // movt r1, #0x4001 -> ignored
    ]);
    const a32Res = inspectFootprintSlice(a32, {
      artifactPath: "/fw/a32_movw_clobber.bin",
      artifactSha256: "e".repeat(64),
      architectureHint: "arm-a32",
      baseAddressHint: 0n,
    });
    expect(a32Res.ok).toBe(true);
    if (a32Res.ok) {
      expect(
        a32Res.value.mmio_apertures.map((a) => a.page_base_address),
      ).toEqual(["0x40000000"]);
    }

    // Thumb: movw r0, #0x1000; adds r0, #4; movt r0, #0x4001 -> cleared;
    //        movw r2, #0x1000; movs r2, #0; movt r2, #0x4000 -> 0x40000000!
    const thumb = Buffer.alloc(20, 0);
    thumb.writeUInt16LE(0xf241, 0); // movw r0, #0x1000
    thumb.writeUInt16LE(0x0000, 2);
    thumb.writeUInt16LE(0x3004, 4); // adds r0, #4 -> clobbers r0
    thumb.writeUInt16LE(0xf2c4, 6); // movt r0, #0x4001 -> ignored
    thumb.writeUInt16LE(0x0001, 8);
    thumb.writeUInt16LE(0xf241, 10); // movw r2, #0x1000
    thumb.writeUInt16LE(0x0200, 12);
    thumb.writeUInt16LE(0x2200, 14); // movs r2, #0
    thumb.writeUInt16LE(0xf2c4, 16); // movt r2, #0x4000 -> 0x40000000
    thumb.writeUInt16LE(0x0200, 18);
    const thumbRes = inspectFootprintSlice(thumb, {
      artifactPath: "/fw/thumb_movw_clobber.bin",
      artifactSha256: "f".repeat(64),
      architectureHint: "arm-thumb",
      baseAddressHint: 0x0800_0000n,
    });
    expect(thumbRes.ok).toBe(true);
    if (thumbRes.ok) {
      expect(
        thumbRes.value.mmio_apertures.map((a) => a.page_base_address),
      ).toEqual(["0x40000000"]);
    }

    // M68k: `move.l #$4ab94000, d0; move.w #$1008, d1; rts` has NO memory access and must NOT
    // misparse embedded immediate `$4ab9` as `TST.L ($4000323c).l`!
    const m68kImm = Buffer.from([
      0x20,
      0x3c,
      0x4a,
      0xb9,
      0x40,
      0x00, // move.l #$4ab94000, d0
      0x32,
      0x3c,
      0x10,
      0x08, // move.w #$1008, d1
      0x4e,
      0x75, // rts
    ]);
    const m68kImmRes = inspectFootprintSlice(m68kImm, {
      artifactPath: "/fw/m68k_imm.bin",
      artifactSha256: "0".repeat(64),
      architectureHint: "m68k",
      baseAddressHint: 0n,
    });
    expect(m68kImmRes.ok).toBe(true);
    if (m68kImmRes.ok) {
      expect(m68kImmRes.value.mmio_apertures).toEqual([]);
      expect(m68kImmRes.value.active_subsystems.mmio_peripherals).toBe(false);
    }

    // MMIO-only RISC-V firmware with caller architecture + base_address hints recommends inspect_firmware_mmio
    const rvMmioOnly = buildWordsLE([
      0x1000_0337, // lui t1(x6), 0x10000 (UART0 MMIO)
      0x0003_2023, // sw x0, 0(t1)
    ]);
    const rvMmioRes = inspectFootprintSlice(rvMmioOnly, {
      artifactPath: "/fw/rv_mmio_only.bin",
      artifactSha256: "1".repeat(64),
      architectureHint: "riscv32",
      baseAddressHint: 0x8000_0000n,
    });
    expect(rvMmioRes.ok).toBe(true);
    if (rvMmioRes.ok) {
      expect(rvMmioRes.value.recommended_probes).toEqual([
        expect.objectContaining({
          operation: "inspect_firmware_mmio",
          suggested_arguments: {
            path: "/fw/rv_mmio_only.bin",
            architecture: "riscv32",
            base_address: "0x80000000",
          },
        }),
      ]);
      expect(
        inspectFirmwareMmioInputSchema.safeParse(
          rvMmioRes.value.recommended_probes[0]?.suggested_arguments,
        ).success,
      ).toBe(true);
    }
  });

  it("yields cooperative cancellation steps during large RISC-V split-immediate follow-up scans", () => {
    const bigRv = Buffer.alloc(64 * 1024, 0);
    // Fill with 32-bit RISC-V NOPs (addi x0, x0, 0 = 0x00000013) plus an MMIO LUI+SW pair at offset 0.
    for (let off = 0; off < bigRv.length; off += 4) {
      bigRv.writeUInt32LE(0x0000_0013, off);
    }
    bigRv.writeUInt32LE(0x1000_0337, 0); // lui t1, 0x10000
    bigRv.writeUInt32LE(0x0003_2023, 4); // sw x0, 0(t1)

    const decoderGen = disassembleSplitImmediateStreamSteps({
      architecture: "riscv32",
      bytes: bigRv,
      scanOffset: 0,
      scanStartAddress: 0x8000_0000n,
      maxWindowInstructions: 64,
    });
    let decoderSteps = 0;
    let decoded;
    while (true) {
      const next = decoderGen.next();
      if (next.done) {
        decoded = next.value;
        break;
      }
      decoderSteps += 1;
    }
    expect(decoderSteps).toBeGreaterThanOrEqual(3);
    expect(decoded.candidates.length).toBe(1);

    const footprintGen = inspectFirmwareHardwareFootprintSteps({
      artifactPath: "/fw/rv_big_followup.bin",
      artifactSha256: "2".repeat(64),
      artifactSizeBytes: bigRv.length,
      architectureHint: "riscv32",
      baseAddressHint: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: bigRv,
      truncatedByScanBudget: false,
      maxApertures: DEFAULT_FOOTPRINT_MAX_APERTURES,
      maxRepresentationBytes: DEFAULT_FOOTPRINT_MAX_REPRESENTATION_BYTES,
    });
    let footprintSteps = 0;
    let footprintRes;
    while (true) {
      const next = footprintGen.next();
      if (next.done) {
        footprintRes = next.value;
        break;
      }
      footprintSteps += 1;
    }
    // Discovery (3 yields) + aperture walk (3 yields) + follow-up split-immediate probe (>=3 yields) + header/pre-probe yields.
    expect(footprintSteps).toBeGreaterThanOrEqual(10);
    expect(footprintRes.ok).toBe(true);
    if (footprintRes.ok) {
      expect(footprintRes.value.recommended_probes[0]?.operation).toBe(
        "inspect_firmware_mmio",
      );
    }
  });
});
