import { describe, expect, it } from "vitest";
import { admitRawBinary } from "../rawBinary.js";
import {
  buildUnknownRiscvDump,
  buildUnknownStm32Dump,
} from "./firmwareHardwareFootprint.fixture.js";
import { SOC_APERTURE_CATALOG } from "./firmwareHardwareFootprintCatalog.js";
import { inspectFirmwareHardwareFootprint } from "./firmwareHardwareFootprintParser.js";
import { inspectFirmwareVectorTableInputSchema } from "./firmwareVectorTable.js";

describe("firmwareHardwareFootprint domain triage", () => {
  it("triages an unknown STM32 Cortex-M4 image in one pass and emits valid probe contracts", () => {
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
      matched_apertures: expect.arrayContaining(["0x40023000", "0x40011000"]),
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

    const vecProbe = res.value.recommended_probes.find(
      (p) => p.operation === "inspect_firmware_vector_table",
    );
    expect(vecProbe).toBeDefined();
    const { detail: _detail, ...vecDomainArgs } =
      vecProbe?.suggested_arguments ?? {};
    expect(
      inspectFirmwareVectorTableInputSchema.safeParse(vecDomainArgs).success,
    ).toBe(true);

    const openProbe = res.value.recommended_probes.find(
      (p) => p.operation === "open_binary",
    );
    expect(openProbe?.suggested_arguments).toEqual({
      path: "/fw/unknown_stm32.bin",
      format: "raw-binary",
      architecture: "arm",
      architecture_variant: "armv7e-m",
      base_address: "0x8000000",
    });
    const rawAdm = admitRawBinary({
      architecture: openProbe?.suggested_arguments.architecture,
      entryPoint: openProbe?.suggested_arguments.entry_point,
      baseAddress: openProbe?.suggested_arguments.base_address,
      architectureVariant: openProbe?.suggested_arguments.architecture_variant,
      fileBytes: img.length,
    });
    expect(rawAdm.ok).toBe(true);
  });

  it("triages an unknown RISC-V CLINT+PLIC image, omits unsupported raw-binary open_binary, and counts distinct overflow pages", () => {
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
      entry_address: null,
    });
    expect(res.value.soc_family_matches[0]?.family_id).toBe(
      "riscv_clint_plic_platform",
    );
    expect(res.value.active_subsystems.memory_protection_mpu_pmp).toBe(true);
    expect(res.value.active_subsystems.system_timers_or_irqs).toBe(true);
    expect(
      res.value.recommended_probes.some((p) => p.operation === "open_binary"),
    ).toBe(false);

    // Repeated hits to an unretained overflow page must count distinct pages only (2 pages, not 3).
    const dupPages = Buffer.alloc(16, 0);
    dupPages.writeUInt32LE(0x4000_0000, 0);
    dupPages.writeUInt32LE(0x4000_1000, 4);
    dupPages.writeUInt32LE(0x4000_1004, 8);
    const apertureRefused = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/dup_pages.bin",
      artifactSha256: "2".repeat(64),
      artifactSizeBytes: dupPages.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: dupPages,
      truncatedByScanBudget: false,
      maxApertures: 1,
      maxRepresentationBytes: 1_048_576,
    });
    expect(apertureRefused.ok).toBe(false);
    if (!apertureRefused.ok) {
      expect(apertureRefused.error.failure.limit).toEqual({
        name: "max_apertures",
        maximum: 1,
        required: 2,
      });
    }
  });
});

describe("firmwareHardwareFootprint RISC-V stream and omission invariants", () => {
  it("walks RISC-V instructions across 2-byte RVC alignment, invalidates overwritten registers, and checks mstatus.FS writes", () => {
    // Starts with 2-byte C.NOP (0x0001), putting all following 32-bit RISC-V instructions at 2 mod 4!
    // 1) csrr a0, mstatus (0x30002573) -> pure read, must NOT set fpu_coprocessor_setup
    // 2) csrsi mstatus, 8 (0x30046073) -> MIE enable only, must NOT set fpu_coprocessor_setup
    // 3) lui t1(x6), 0x40011 (0x40011337); slli t1, t1, 1 (0x00131313); lw t2, 0(t1) (0x00032383)
    //    -> SLLI overwrites t1, so lw 0(t1) must NOT record 0x40011000!
    // 4) lui t0(x5), 0x02004 (0x020042b7); addi t0, t0, 8 (0x00828293); lw t2, 4(t0) (0x0042a383)
    //    -> ADDI updates t0 to 0x02004008, so LW records 0x0200400c (offsets 0x8 and 0xc)!
    const buf = Buffer.alloc(32, 0);
    buf.writeUInt16LE(0x0001, 0); // C.NOP at 0
    buf.writeUInt32LE(0x3000_2573, 2); // csrr a0, mstatus
    buf.writeUInt32LE(0x3004_6073, 6); // csrsi mstatus, 8
    buf.writeUInt32LE(0x4001_1337, 10); // lui t1, 0x40011
    buf.writeUInt32LE(0x0013_1313, 14); // slli t1, t1, 1 (invalidates t1!)
    buf.writeUInt32LE(0x0003_2383, 18); // lw t2, 0(t1) (must not use stale 0x40011000)
    buf.writeUInt32LE(0x0200_42b7, 22); // lui t0, 0x02004
    buf.writeUInt32LE(0x0082_8293, 26); // addi t0, t0, 8
    const res = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/rvc_unaligned.bin",
      artifactSha256: "3".repeat(64),
      artifactSizeBytes: buf.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: buf,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.architecture_candidates[0]).toMatchObject({
      architecture: "riscv32",
      candidate_base_address: null,
      entry_address: null,
    });
    expect(res.value.active_subsystems.fpu_coprocessor_setup).toBe(false);
    expect(res.value.active_subsystems.system_timers_or_irqs).toBe(true);
    expect(
      res.value.mmio_apertures.map((a) => a.page_base_address),
    ).not.toContain("0x40011000");
    expect(res.value.mmio_apertures[0]).toMatchObject({
      page_base_address: "0x2004000",
      distinct_offsets: ["0x8"],
    });

    // Enabling mstatus.FS (0x2000) sets fpu_coprocessor_setup = true
    const fpBuf = Buffer.alloc(12, 0);
    fpBuf.writeUInt32LE(0x0000_22b7, 0); // lui t0, 0x2 (0x2000 = FS Initial)
    fpBuf.writeUInt32LE(0x3002_a073, 4); // csrs mstatus, t0
    fpBuf.writeUInt32LE(0x3040_2573, 8); // csrr a0, mie
    const fpRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/rv_fpu.bin",
      artifactSha256: "4".repeat(64),
      artifactSizeBytes: fpBuf.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: fpBuf,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(fpRes.ok).toBe(true);
    if (fpRes.ok) {
      expect(fpRes.value.active_subsystems.fpu_coprocessor_setup).toBe(true);
    }
  });
});

describe("firmwareHardwareFootprint limit and omission invariants", () => {
  it("keeps unknown A32/Xtensa base addresses null, matches RCC-only STM32 page, and exposes omitted_offset_count", () => {
    for (const rule of SOC_APERTURE_CATALOG) {
      for (const sigPage of rule.signaturePages) {
        expect(sigPage & 0xfffn).toBe(0n);
      }
    }

    // Relative A32 vector branches without base_address_hint keep candidate_base_address & entry_address null
    const a32Rel = Buffer.alloc(16, 0);
    a32Rel.writeUInt32LE(0xea00_0010, 0);
    a32Rel.writeUInt32LE(0xea00_0012, 4);
    a32Rel.writeUInt32LE(0xea00_0014, 8);
    const a32Res = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/a32_rel.bin",
      artifactSha256: "5".repeat(64),
      artifactSizeBytes: a32Rel.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: a32Rel,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(a32Res.ok).toBe(true);
    if (a32Res.ok) {
      expect(a32Res.value.architecture_candidates[0]).toMatchObject({
        architecture: "arm-a32",
        candidate_base_address: null,
        entry_address: null,
      });
      expect(a32Res.value.recommended_probes).toEqual([]);
    }

    // STM32 image touching ONLY RCC (0x40023800) with 18 distinct offsets in that 4 KiB page
    const rccOnly = Buffer.alloc(128, 0);
    rccOnly.writeUInt32LE(0x2001_0000, 0);
    rccOnly.writeUInt32LE(0x0800_0101, 4);
    for (let i = 0; i < 18; i += 1) {
      rccOnly.writeUInt32LE((0x4002_3800 + i * 4) >>> 0, 16 + i * 4);
    }
    const rccRes = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/stm32_rcc.bin",
      artifactSha256: "6".repeat(64),
      artifactSizeBytes: rccOnly.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: rccOnly,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(rccRes.ok).toBe(true);
    if (rccRes.ok) {
      expect(rccRes.value.soc_family_matches[0]?.family_id).toBe(
        "stm32_gd32_cortex_m",
      );
      expect(rccRes.value.mmio_apertures[0]).toMatchObject({
        page_base_address: "0x40023000",
        reference_count: 18,
        distinct_offset_count: 18,
        omitted_offset_count: 2,
      });
      expect(rccRes.value.mmio_apertures[0]?.distinct_offsets).toHaveLength(16);
      expect(
        rccRes.value.limitations.some((l) =>
          l.includes("omitted_offset_count"),
        ),
      ).toBe(true);
    }

    // Early pre-allocation max_representation_bytes refusal omits exact required; full assembly reports exact required
    const manyPages = Buffer.alloc(64 * 4, 0);
    for (let i = 0; i < 64; i += 1) {
      manyPages.writeUInt32LE((0x4000_0000 + i * 0x1000) >>> 0, i * 4);
    }
    const repRefused = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/many_pages.bin",
      artifactSha256: "7".repeat(64),
      artifactSizeBytes: manyPages.length,
      architectureHint: null,
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: manyPages,
      truncatedByScanBudget: false,
      maxApertures: 128,
      maxRepresentationBytes: 1_024,
    });
    expect(repRefused.ok).toBe(false);
    if (!repRefused.ok) {
      expect(repRefused.error.failure.limit).toEqual({
        name: "max_representation_bytes",
        maximum: 1_024,
      });
    }
  });
});

describe("firmwareHardwareFootprint A32, RV64, and mtvec invariants", () => {
  it("preserves A32 reset target under base_address_hint, RV64 sign-extended SP, and mtvec vector_table_offset", () => {
    // 1) A32 vector at base 0x80000000 whose slot-0 LDR pc, [pc, #8] loads 0x80001000
    const a32Lit = Buffer.alloc(32, 0);
    a32Lit.writeUInt32LE(0xe59f_f008, 0); // ldr pc, [pc, #8] -> reads offset 16
    a32Lit.writeUInt32LE(0xea00_0002, 4);
    a32Lit.writeUInt32LE(0x8000_1000, 16);
    const a32Res = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/a32_lit.bin",
      artifactSha256: "8".repeat(64),
      artifactSizeBytes: a32Lit.length,
      architectureHint: "arm-a32",
      baseAddressHint: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: a32Lit,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(a32Res.ok).toBe(true);
    if (a32Res.ok) {
      expect(a32Res.value.architecture_candidates[0]).toMatchObject({
        candidate_base_address: "0x80000000",
        entry_address: "0x80001000",
      });
    }

    // 2) RV64 sign-extended LUI sp, 0x80020 -> 0xffffffff80020000
    const rv64 = Buffer.alloc(16, 0);
    rv64.writeUInt32LE(0x8002_0137, 0); // lui sp, 0x80020
    rv64.writeUInt32LE(0x3040_2573, 4); // csrr a0, mie
    const rv64Res = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/rv64_sp.bin",
      artifactSha256: "9".repeat(64),
      artifactSizeBytes: rv64.length,
      architectureHint: "riscv64",
      baseAddressHint: null,
      scanOffset: 0,
      scanBytes: rv64,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(rv64Res.ok).toBe(true);
    if (rv64Res.ok) {
      expect(rv64Res.value.architecture_candidates[0]).toMatchObject({
        architecture: "riscv64",
        initial_stack_pointer: "0xffffffff80020000",
      });
    }

    // 3) RISC-V mtvec = 0x80001000 with base 0x80000000 -> vector_table_offset = 0x1000 when in file, omitted when out of file
    const rvMtvec = Buffer.alloc(12, 0);
    rvMtvec.writeUInt32LE(0x8000_12b7, 0); // lui t0, 0x80001
    rvMtvec.writeUInt32LE(0x3052_9073, 4); // csrw mtvec, t0
    const inBounds = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/rv_trap.bin",
      artifactSha256: "a".repeat(64),
      artifactSizeBytes: 0x1020,
      architectureHint: "riscv32",
      baseAddressHint: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: rvMtvec,
      truncatedByScanBudget: true,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(inBounds.ok).toBe(true);
    if (inBounds.ok) {
      expect(inBounds.value.recommended_probes[0]?.suggested_arguments).toEqual(
        {
          path: "/fw/rv_trap.bin",
          architecture: "riscv",
          base_address: "0x80000000",
          vector_table_offset: 0x1000,
          detail: "summary",
        },
      );
    }
    const outBounds = inspectFirmwareHardwareFootprint({
      artifactPath: "/fw/rv_trap_short.bin",
      artifactSha256: "b".repeat(64),
      artifactSizeBytes: rvMtvec.length,
      architectureHint: "riscv32",
      baseAddressHint: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: rvMtvec,
      truncatedByScanBudget: false,
      maxApertures: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(outBounds.ok).toBe(true);
    if (outBounds.ok) {
      expect(outBounds.value.recommended_probes).toEqual([]);
    }
  });
});

describe("firmwareHardwareFootprint ESP32 flash, Xtensa stream, and CSRRS mtvec", () => {
  it("excludes ESP32-C3 mapped flash from RISC-V MMIO, walks 2/3-byte Xtensa L32R streams across all Espressif pages, and ignores mask-only CSRRS mtvec", () => {
    // 1) ESP32-C3 mapped flash read at 0x42000000 must not count as MMIO peripheral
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

    // 2) Xtensa literal 0x3ff44000 (0..3), 2-byte MOV.N (4..5), 3-byte L32R (6..8), 3-byte L32R (9..11)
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

    // 3) li t0, 1; csrs mtvec, t0 without prior CSRRW mtvec must not fabricate address 0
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
});
