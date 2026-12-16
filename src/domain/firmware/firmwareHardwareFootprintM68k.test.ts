import { describe, expect, it } from "vitest";
import {
  buildM68kImage,
  buildWordsLE,
  inspectFootprintSlice,
} from "./firmwareHardwareFootprint.fixture.js";
import { inspectFirmwareMmioInputSchema } from "./firmwareMmio.js";
import { parseFirmwareMmioSynthesis } from "./firmwareMmioSynthesisParser.js";

describe("firmwareHardwareFootprint M68k vector table extent and handler coverage", () => {
  it("scans M68k exception handlers placed before ResetPC without treating vector pointers as opcodes", () => {
    // Base 0x0, ResetPC 0x800, BusError handler at 0x440 (after 256-slot 0x400 vector table)
    const img = buildM68kImage({
      size: 0x900,
      ssp: 0x0020_0000,
      reset: 0x0000_0800,
      busError: 0x0000_0440,
      addressError: 0x0000_0440,
    });
    // Vector slot 64 (0x100) holds valid in-image handler 0x0000_23c0 in a larger image or 0x0000_0460;
    // ensure vector words inside 0..0x3ff are NOT decoded as instructions:
    img.writeUInt32BE(0x0000_0460, 0x100);
    img.writeUInt16BE(0x4ab9, 0x440); // tst.l ($40001008).l
    img.writeUInt32BE(0x4000_1008, 0x442);
    img.writeUInt16BE(0x4e73, 0x446); // rte
    img.writeUInt16BE(0x46fc, 0x800); // move.w #$2700, sr
    img.writeUInt16BE(0x2700, 0x802);
    img.writeUInt16BE(0x60fe, 0x804); // bra.s *
    img.writeUInt16BE(0x4e71, 0x806); // nop (aligns remaining 0x0000_0000 words to 4 bytes)

    const res = inspectFootprintSlice(img, {
      artifactPath: "/fw/m68k_early_handler.bin",
      artifactSha256: "a".repeat(64),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.architecture_candidates[0]).toMatchObject({
      architecture: "m68k",
      candidate_base_address: "0x0",
      entry_address: "0x800",
    });
    expect(res.value.mmio_apertures).toEqual([
      expect.objectContaining({
        page_base_address: "0x40001000",
        distinct_offsets: ["0x8"],
      }),
    ]);
    expect(res.value.coverage).toEqual({
      status: "complete",
      examined_bytes: 0x900,
      available_from_offset_bytes: 0x900,
    });
  });

  it("scans compact M68k handlers before 0x400 and reports partial coverage when a 2-mod-4 handler leaves a gap", () => {
    // 1) Compact 64-vector table (0x00..0xff), BusError handler at 0x100, ResetPC at 0x800
    const compact = buildM68kImage({
      size: 0x820,
      ssp: 0x0020_0000,
      reset: 0x0000_0800,
      busError: 0x0000_0100,
      addressError: 0x0000_0100,
    });
    compact.writeUInt16BE(0x4ab9, 0x100); // tst.l ($40002004).l
    compact.writeUInt32BE(0x4000_2004, 0x102);
    compact.writeUInt16BE(0x4e73, 0x106);

    const compactRes = inspectFootprintSlice(compact, {
      artifactPath: "/fw/m68k_compact_0x100.bin",
      artifactSha256: "b".repeat(64),
    });
    expect(compactRes.ok).toBe(true);
    if (compactRes.ok) {
      expect(compactRes.value.mmio_apertures[0]?.page_base_address).toBe(
        "0x40002000",
      );
      expect(compactRes.value.coverage).toEqual({
        status: "complete",
        examined_bytes: 0x820,
        available_from_offset_bytes: 0x820,
      });
    }

    // 2) 4 vector slots (0x00..0x0f = 16 bytes), 2-byte alignment pad at 0x10..0x11, ResetPC = 0x12 (2 mod 4)
    const midSlot = buildM68kImage({
      size: 26,
      ssp: 0x0020_0000,
      reset: 0x0000_0012,
      busError: 0x0000_0012,
      addressError: 0x0000_0012,
    });
    midSlot.writeUInt16BE(0xffff, 16); // 2 unexamined bytes between vector slot 3 and handler at 0x12
    midSlot.writeUInt16BE(0x4ab9, 18); // tst.l ($40001008).l at 0x12..0x17
    midSlot.writeUInt32BE(0x4000_1008, 20);
    midSlot.writeUInt16BE(0x4e75, 24); // rts at 0x18..0x19

    const midRes = inspectFootprintSlice(midSlot, {
      artifactPath: "/fw/m68k_midslot_gap.bin",
      artifactSha256: "c".repeat(64),
    });
    expect(midRes.ok).toBe(true);
    if (midRes.ok) {
      expect(midRes.value.mmio_apertures[0]?.page_base_address).toBe(
        "0x40001000",
      );
      expect(midRes.value.coverage).toEqual({
        status: "partial",
        examined_bytes: 24,
        available_from_offset_bytes: 26,
      });
      expect(
        midRes.value.limitations.some((l) =>
          l.includes("Skipped 2 unexamined byte(s) at offset 16..18"),
        ),
      ).toBe(true);
    }
  });
});

describe("firmwareHardwareFootprint M68k ILLEGAL and ARM MOVW follow-ups", () => {
  it("treats M68k ILLEGAL/BGND as 2-byte instructions and omits inspect_firmware_mmio on MOVW/MOVT-only ARM", () => {
    // 1) M68k `illegal` (0x4afc, 2 bytes) + `tst.l ($40001008).l` (4a b9 40 00 10 08) + `rts` (4e 75)
    const illegalSeq = Buffer.from([
      0x4a, 0xfc, 0x4a, 0xb9, 0x40, 0x00, 0x10, 0x08, 0x4e, 0x75,
    ]);
    const illegalRes = inspectFootprintSlice(illegalSeq, {
      artifactPath: "/fw/m68k_illegal.bin",
      artifactSha256: "d".repeat(64),
      architectureHint: "m68k",
    });
    expect(illegalRes.ok).toBe(true);
    if (illegalRes.ok) {
      expect(illegalRes.value.mmio_apertures).toEqual([
        expect.objectContaining({
          page_base_address: "0x40001000",
          distinct_offsets: ["0x8"],
        }),
      ]);
    }

    // 2) ARM A32 MOVW/MOVT-only firmware records the aperture but omits inspect_firmware_mmio
    const a32MovwOnly = buildWordsLE([
      0xe301_0000, // movw r0, #0x1000
      0xe344_0000, // movt r0, #0x4000
    ]);
    const movwRes = inspectFootprintSlice(a32MovwOnly, {
      artifactPath: "/fw/a32_movw_only.bin",
      artifactSha256: "e".repeat(64),
      architectureHint: "arm-a32",
      baseAddressHint: 0x0800_0000n,
    });
    expect(movwRes.ok).toBe(true);
    if (movwRes.ok) {
      expect(movwRes.value.mmio_apertures[0]?.page_base_address).toBe(
        "0x40001000",
      );
      expect(
        movwRes.value.recommended_probes.some(
          (p) => p.operation === "inspect_firmware_mmio",
        ),
      ).toBe(false);
    }

    // 3) MULS.W / DIVS.W / CHK.W (2-byte immediate) and ADDA.L (4-byte immediate) keep subsequent TST.L aligned
    const mulsSeq = Buffer.from([
      0xc1,
      0xfc,
      0x00,
      0x07, // muls.w #7, d0 (4 bytes)
      0x83,
      0xfc,
      0x00,
      0x03, // divs.w #3, d1 (4 bytes)
      0x41,
      0xbc,
      0x00,
      0x05, // chk.w #5, d0 (4 bytes)
      0xd1,
      0xfc,
      0x00,
      0x00,
      0x10,
      0x00, // adda.l #0x1000, a0 (6 bytes)
      0x4a,
      0xb9,
      0x40,
      0x00,
      0x10,
      0x08, // tst.l ($40001008).l (6 bytes)
      0x4e,
      0x75, // rts (2 bytes)
    ]);
    const mulsRes = inspectFootprintSlice(mulsSeq, {
      artifactPath: "/fw/m68k_muls_divs.bin",
      artifactSha256: "f".repeat(64),
      architectureHint: "m68k",
    });
    expect(mulsRes.ok).toBe(true);
    if (mulsRes.ok) {
      expect(mulsRes.value.mmio_apertures).toEqual([
        expect.objectContaining({
          page_base_address: "0x40001000",
          distinct_offsets: ["0x8"],
        }),
      ]);
    }
  });
});

describe("firmwareHardwareFootprint M68k MULL/DIVL and literal-pool window omissions", () => {
  it("sizes MULU.L register operands as 4 bytes and records out-of-window PC-relative literal loads", () => {
    // 4) M68020+ MULU.L d0, d0 (4c00 0000) advances 4 bytes (not 2) so following TST.L stays aligned
    const mullSeq = Buffer.from([
      0x4c,
      0x00,
      0x00,
      0x00, // mulu.l d0, d0 (4 bytes)
      0x4a,
      0xb9,
      0x40,
      0x00,
      0x10,
      0x08, // tst.l ($40001008).l (6 bytes)
      0x4e,
      0x75, // rts (2 bytes)
    ]);
    const mullRes = inspectFootprintSlice(mullSeq, {
      artifactPath: "/fw/m68k_mull_reg.bin",
      artifactSha256: "1".repeat(64),
      architectureHint: "m68k",
    });
    expect(mullRes.ok).toBe(true);
    if (mullRes.ok) {
      expect(mullRes.value.mmio_apertures).toEqual([
        expect.objectContaining({
          page_base_address: "0x40001000",
          distinct_offsets: ["0x8"],
        }),
      ]);
    }

    // 5) ARM A32 PC-relative load targeting before scan_offset marks coverage partial and reports unresolved count
    const a32Slice = buildWordsLE([0xe51f_000c]); // ldr r0, [pc, #-12] -> targets file offset 0 when at scan_offset=4
    const poolOmitRes = inspectFootprintSlice(a32Slice, {
      artifactPath: "/fw/a32_back_pool.bin",
      artifactSha256: "2".repeat(64),
      artifactSizeBytes: 8,
      architectureHint: "arm-a32",
      baseAddressHint: 0x0800_0000n,
      scanOffset: 4,
    });
    expect(poolOmitRes.ok).toBe(true);
    if (poolOmitRes.ok) {
      expect(poolOmitRes.value.coverage.status).toBe("partial");
      expect(
        poolOmitRes.value.limitations.some((l) =>
          l.includes(
            "1 PC-relative literal-pool load target(s) outside scan_range 4..8",
          ),
        ),
      ).toBe(true);
    }
  });
});

describe("firmwareHardwareFootprint RV64 pmpcfg4..14 and SRAM load SoC matching", () => {
  it("recognizes higher PMP configuration CSRs with RV64 even-CSR filtering and matches STM32 RAM payloads", () => {
    // 1) RV64 `csrw pmpcfg4, a0` (0x3a45_1073) sets mpuOrPmp=true, while odd `csrw pmpcfg5, a0` (0x3a55_1073) is ignored on RV64
    const rv64Even = buildWordsLE([0x3a45_1073, 0x0000_8067]); // csrw pmpcfg4, a0; ret
    const evenRes = inspectFootprintSlice(rv64Even, {
      artifactPath: "/fw/rv64_pmpcfg4.bin",
      artifactSha256: "3".repeat(64),
      architectureHint: "riscv64",
      baseAddressHint: 0x8000_0000n,
    });
    expect(evenRes.ok).toBe(true);
    if (evenRes.ok) {
      expect(evenRes.value.active_subsystems.memory_protection_mpu_pmp).toBe(
        true,
      );
    }

    const rv64Odd = buildWordsLE([0x3a55_1073, 0x0000_8067]); // csrw pmpcfg5, a0 (illegal on RV64); ret
    const oddRes = inspectFootprintSlice(rv64Odd, {
      artifactPath: "/fw/rv64_pmpcfg5.bin",
      artifactSha256: "4".repeat(64),
      architectureHint: "riscv64",
      baseAddressHint: 0x8000_0000n,
    });
    expect(oddRes.ok).toBe(true);
    if (oddRes.ok) {
      expect(oddRes.value.active_subsystems.memory_protection_mpu_pmp).toBe(
        false,
      );
    }

    // 2) STM32 Thumb snippet loaded at SRAM 0x20000000 referencing RCC, USART1, and IWDG matches stm32_gd32_cortex_m + watchdog
    const stm32Ram = Buffer.alloc(24, 0);
    stm32Ram.writeUInt16LE(0x4802, 0); // ldr r0, [pc, #8] -> off 12
    stm32Ram.writeUInt16LE(0x4903, 2); // ldr r1, [pc, #12] -> off 16
    stm32Ram.writeUInt16LE(0x4a03, 4); // ldr r2, [pc, #12] -> off 20
    stm32Ram.writeUInt16LE(0x4770, 6); // bx lr
    stm32Ram.writeUInt32LE(0x4002_3800, 12); // STM32 RCC
    stm32Ram.writeUInt32LE(0x4001_1000, 16); // STM32 USART1
    stm32Ram.writeUInt32LE(0x4000_3000, 20); // STM32 IWDG
    const ramRes = inspectFootprintSlice(stm32Ram, {
      artifactPath: "/fw/stm32_sram.bin",
      artifactSha256: "5".repeat(64),
      architectureHint: "arm-thumb",
      baseAddressHint: 0x2000_0000n,
    });
    expect(ramRes.ok).toBe(true);
    if (ramRes.ok) {
      expect(ramRes.value.soc_family_matches[0]?.family_id).toBe(
        "stm32_gd32_cortex_m",
      );
      expect(ramRes.value.active_subsystems.hardware_watchdog).toBe(true);
    }
  });
});

describe("firmwareHardwareFootprint RISC-V MMIO follow-up window sizing", () => {
  it("sizes max_window_instructions for wide LUI-to-store spans and omits follow-up beyond the 64-instruction cap", () => {
    // 1) lui a0, 0x10000 + 17 x `addi a1, x0, 1` + `sw zero, 0(a0)` requires max_window_instructions=18
    const wideRv = buildWordsLE([
      0x1000_0537,
      ...Array<number>(17).fill(0x0010_0593),
      0x0005_2023,
    ]);

    const fpRes = inspectFootprintSlice(wideRv, {
      artifactPath: "/fw/rv_wide_window.bin",
      artifactSha256: "6".repeat(64),
      architectureHint: "riscv32",
      baseAddressHint: 0x8000_0000n,
    });
    expect(fpRes.ok).toBe(true);
    if (fpRes.ok) {
      const mmioProbe = fpRes.value.recommended_probes.find(
        (p) => p.operation === "inspect_firmware_mmio",
      );
      expect(mmioProbe?.suggested_arguments).toEqual({
        path: "/fw/rv_wide_window.bin",
        architecture: "riscv32",
        base_address: "0x80000000",
        max_window_instructions: 18,
      });
      const parsedArgs = inspectFirmwareMmioInputSchema.parse(
        mmioProbe?.suggested_arguments,
      );
      const mmioSuggested = parseFirmwareMmioSynthesis({
        artifact: {
          path: parsedArgs.path,
          sha256: "6".repeat(64),
          bytes: wideRv.length,
        },
        architecture: "riscv32",
        baseAddressHex: parsedArgs.base_address,
        scanOffset: parsedArgs.scan_offset,
        maxScanBytes: parsedArgs.max_scan_bytes,
        maxWindowInstructions: parsedArgs.max_window_instructions,
        mmioOnly: parsedArgs.mmio_only,
        scanBytes: wideRv,
        svdSupplied: false,
        svdPeripherals: [],
        svdSkipped: [],
      });
      expect(mmioSuggested.ok).toBe(true);
      if (mmioSuggested.ok) {
        expect(mmioSuggested.value.accesses).toMatchObject([
          { address: "0x10000000", access_kind: "store" },
        ]);
      }
    }

    // 2) >64 intervening instructions still records the MMIO aperture, while omitting inspect_firmware_mmio
    const beyondCap = buildWordsLE([
      0x1000_0537,
      ...Array<number>(65).fill(0x0010_0593),
      0x0005_2023,
    ]);
    const beyondRes = inspectFootprintSlice(beyondCap, {
      artifactPath: "/fw/rv_beyond_64.bin",
      artifactSha256: "7".repeat(64),
      architectureHint: "riscv32",
      baseAddressHint: 0x8000_0000n,
    });
    expect(beyondRes.ok).toBe(true);
    if (beyondRes.ok) {
      expect(beyondRes.value.mmio_apertures).toMatchObject([
        { page_base_address: "0x10000000" },
      ]);
      expect(
        beyondRes.value.recommended_probes.some(
          (p) => p.operation === "inspect_firmware_mmio",
        ),
      ).toBe(false);
    }

    // 3) `lui a0, 0x10000; fadd.s fa0, fa0, fa1; sw zero, 0(a0)` retains the footprint aperture,
    //    while withholding inspect_firmware_mmio because the destination decoder clears integer a0 on fadd.s
    const fpClobber = buildWordsLE([0x1000_0537, 0x00b5_0553, 0x0005_2023]);
    const fpClobberRes = inspectFootprintSlice(fpClobber, {
      artifactPath: "/fw/rv_fadd_between.bin",
      artifactSha256: "8".repeat(64),
      architectureHint: "riscv32",
      baseAddressHint: 0x8000_0000n,
    });
    expect(fpClobberRes.ok).toBe(true);
    if (fpClobberRes.ok) {
      expect(fpClobberRes.value.mmio_apertures).toMatchObject([
        { page_base_address: "0x10000000" },
      ]);
      expect(
        fpClobberRes.value.recommended_probes.some(
          (p) => p.operation === "inspect_firmware_mmio",
        ),
      ).toBe(false);
    }

    // 4) A32 literal-pool load of 0x40001000 and Thumb literal-pool loads of RP2040 SIO (0xD0000000)
    //    or Nordic FICR (0x10000000) record footprint apertures while omitting inspect_firmware_mmio
    //    because the destination classifier marks them "other" when mmio_only defaults to true.
    //    A32: ldr r0, [pc, #0] (0xe59f0000) at +0 -> pool at +8 holding 0x40001000
    const a32Literal = buildWordsLE([0xe59f_0000, 0xe1a0_0000, 0x4000_1000]);
    const a32LitRes = inspectFootprintSlice(a32Literal, {
      artifactPath: "/fw/a32_lit.bin",
      artifactSha256: "9".repeat(64),
      architectureHint: "arm-a32",
      baseAddressHint: 0x0000_0000n,
    });
    expect(a32LitRes.ok).toBe(true);
    if (a32LitRes.ok) {
      expect(a32LitRes.value.mmio_apertures).toMatchObject([
        { page_base_address: "0x40001000" },
      ]);
      expect(
        a32LitRes.value.recommended_probes.some(
          (p) => p.operation === "inspect_firmware_mmio",
        ),
      ).toBe(false);
    }

    // Thumb: ldr r0, [pc, #0] (0x4800) + nop (0xbf00) + pool word 0xD0000000 (RP2040 SIO)
    const thumbSio = Buffer.alloc(8);
    thumbSio.writeUInt16LE(0x4800, 0);
    thumbSio.writeUInt16LE(0xbf00, 2);
    thumbSio.writeUInt32LE(0xd000_0000, 4);
    const thumbSioRes = inspectFootprintSlice(thumbSio, {
      artifactPath: "/fw/rp_sio.bin",
      artifactSha256: "a".repeat(64),
      architectureHint: "arm-thumb",
      baseAddressHint: 0x1000_0000n,
    });
    expect(thumbSioRes.ok).toBe(true);
    if (thumbSioRes.ok) {
      expect(thumbSioRes.value.mmio_apertures).toMatchObject([
        { page_base_address: "0xd0000000" },
      ]);
      expect(
        thumbSioRes.value.recommended_probes.some(
          (p) => p.operation === "inspect_firmware_mmio",
        ),
      ).toBe(false);
    }

    // 5) Confirmed Cortex-M vector slots (including slots after an erased 0xFFFFFFFF NOR-flash entry)
    //    are excluded from Thumb instruction scanning so unused data at 0x110 is not invented as an RCC aperture.
    const vecImg = Buffer.alloc(0x130, 0);
    vecImg.writeUInt32LE(0x2001_0000, 0x00); // InitialSP
    vecImg.writeUInt32LE(0x0800_0101, 0x04); // Reset -> 0x100
    vecImg.writeUInt32LE(0xffff_ffff, 0x08); // erased NOR flash slot
    vecImg.writeUInt32LE(0x0800_4841, 0x0c); // valid Thumb HardFault handler whose low halfword looks like ldr r0, [pc, #260] -> 0x114
    vecImg.writeUInt16LE(0x4770, 0x100); // bx lr
    vecImg.writeUInt32LE(0x4002_3800, 0x114); // unused RCC address literal
    const vecRes = inspectFootprintSlice(vecImg, {
      artifactPath: "/fw/cortexm_nmi_vec.bin",
      artifactSha256: "b".repeat(64),
    });
    expect(vecRes.ok).toBe(true);
    if (vecRes.ok) {
      expect(vecRes.value.mmio_apertures).toEqual([]);
      expect(vecRes.value.soc_family_matches).toEqual([]);
    }

    // 6) M68010+ `moves.l d0, ($40001008).l` (0e b9 08 00 40 00 10 08) decodes its extension word + abs.L EA.
    const movesSeq = Buffer.from([
      0x0e,
      0xb9,
      0x08,
      0x00,
      0x40,
      0x00,
      0x10,
      0x08, // moves.l d0, ($40001008).l (8 bytes)
      0x4e,
      0x75, // rts (2 bytes)
    ]);
    const movesRes = inspectFootprintSlice(movesSeq, {
      artifactPath: "/fw/m68k_moves.bin",
      artifactSha256: "c".repeat(64),
      architectureHint: "m68k",
    });
    expect(movesRes.ok).toBe(true);
    if (movesRes.ok) {
      expect(movesRes.value.coverage.status).toBe("complete");
      expect(movesRes.value.mmio_apertures).toEqual([
        expect.objectContaining({
          page_base_address: "0x40001000",
          distinct_offsets: ["0x8"],
        }),
      ]);
    }
  });
});
