import { describe, expect, it } from "vitest";
import {
  classifyLoadedConstant,
  EMPTY_SVD_PERIPHERAL_PROFILE,
  parseSvdPeripheralSpans,
} from "./firmwareLiteralPoolRegions.js";
import { scanFirmwareLiteralPools } from "./firmwareLiteralPoolScanner.js";

const SAMPLE_SVD = `<device>
  <name>STM32F4</name>
  <peripherals>
    <peripheral>
      <name>USART1</name>
      <baseAddress>0x40011000</baseAddress>
      <addressBlock>
        <offset>0x0</offset>
        <size>0x400</size>
        <usage>registers</usage>
      </addressBlock>
    </peripheral>
    <peripheral derivedFrom="USART1">
      <name>USART2</name>
      <baseAddress>0x40004400</baseAddress>
    </peripheral>
  </peripherals>
</device>`;

describe("firmwareLiteralPools domain scanner", () => {
  it("decodes Thumb-1 LDR and Thumb-2 LDR.W loads, attributes SCB.VTOR and SVD peripherals, and skips forward pool data words", () => {
    const buf = Buffer.alloc(32, 0x00);
    buf.writeUInt16LE(0x4804, 0x00);
    buf.writeUInt16LE(0xbf00, 0x02);
    buf.writeUInt16LE(0xf8df, 0x04);
    buf.writeUInt16LE(0x4010, 0x06);
    buf.writeUInt16LE(0x4904, 0x08);
    for (let p = 0x0a; p < 0x14; p += 2) buf.writeUInt16LE(0xbf00, p);
    buf.writeUInt32LE(0xe000_ed08, 0x14);
    buf.writeUInt32LE(0x4001_1004, 0x18);
    buf.writeUInt32LE(0x4000_440c, 0x1c);

    const svd = parseSvdPeripheralSpans(SAMPLE_SVD);
    expect(svd.ok).toBe(true);
    if (!svd.ok) return;

    const res = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/fw.bin",
        sha256: "a".repeat(64),
        bytes: buf.length,
      },
      fileBytes: buf,
      architecture: "arm-thumb",
      baseAddressHex: "0x08000000",
      scanOffset: 0,
      maxScanBytes: 64,
      mmioOnly: false,
      svdSupplied: true,
      svdProfile: svd.value,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.decoder).toMatchObject({ resolved_pool_loads: 3 });
    expect(res.value.counts.mmio_accesses).toBe(3);
    expect(res.value.svd_profile.matched_access_count).toBe(2);
    expect(res.value.accesses[0]).toMatchObject({
      instruction_address: "0x8000000",
      mnemonic: "ldr",
      address_register: "r0",
      address: "0xe000ed08",
      region_kind: "cortex_m_ppb_scs",
      architectural_block: "SCB.VTOR",
    });
    expect(res.value.accesses[1]).toMatchObject({
      instruction_address: "0x8000004",
      mnemonic: "ldr.w",
      address_register: "r4",
      address: "0x40011004",
      region_kind: "cortex_m_peripheral",
      peripheral_name: "USART1",
      register_offset: "0x4",
    });
    expect(res.value.accesses[2]).toMatchObject({
      instruction_address: "0x8000008",
      peripheral_name: "USART2",
      register_offset: "0xc",
    });
    // Equal access counts order groups by base address; SVD groups rest on the profile.
    expect(res.value.peripheral_groups).toMatchObject([
      {
        base_address: "0x40004400",
        peripheral_name: "USART2",
        basis: "explicit_profile",
        distinct_addresses: ["0x4000440c"],
      },
      {
        base_address: "0x40011000",
        peripheral_name: "USART1",
        basis: "explicit_profile",
      },
      {
        base_address: "0xe000e000",
        architectural_block: "SCB.VTOR",
        region_kind: "cortex_m_ppb_scs",
        basis: "architecture_manual",
        sample_instruction_addresses: ["0x8000000"],
      },
    ]);
  });

  it("suppresses pool halfwords at non-4-byte file offsets when arm-thumb base_address ends in 2", () => {
    // base_address = 0x08000002:
    // offset 0 (0x08000002): 0x4800 (`ldr r0, [pc, #0x0]`) -> Align(0x08000006, 4) = 0x08000004 -> file offset 2..5
    // offset 2..5: pool word 0x40004801 -> halfword at offset 2 is 0x4801 (`ldr r0, [pc, #0x4]` targeting 0x0800000c = offset 10!)
    // offset 6: 0x4770 (`bx lr`)
    // offset 10..13: 0x50000000 (would be falsely loaded if 0x4801 at offset 2 were decoded as code!)
    const forwardBuf = Buffer.alloc(16, 0x00);
    forwardBuf.writeUInt16LE(0x4800, 0x00);
    forwardBuf.writeUInt32LE(0x4000_4801, 0x02);
    forwardBuf.writeUInt16LE(0x4770, 0x06);
    forwardBuf.writeUInt32LE(0x5000_0000, 0x0a);

    const forwardRes = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/thumb_base2.bin",
        sha256: "1".repeat(64),
        bytes: forwardBuf.length,
      },
      fileBytes: forwardBuf,
      architecture: "arm-thumb",
      baseAddressHex: "0x08000002",
      scanOffset: 0,
      maxScanBytes: 64,
      mmioOnly: false,
      svdSupplied: false,
    });
    expect(forwardRes.ok).toBe(true);
    if (!forwardRes.ok) return;
    expect(forwardRes.value.accesses).toHaveLength(1);
    expect(forwardRes.value.decoder).toMatchObject({
      suppressed_pool_slot_overlaps: 1,
    });
    expect(forwardRes.value.accesses[0]).toMatchObject({
      instruction_offset: 0,
      instruction_address: "0x8000002",
      source: expect.objectContaining({
        pool_offset: 2,
        pool_address: "0x8000004",
      }),
      address: "0x40004801",
    });

    // Backward Thumb-2 `ldr.w r1, [pc, #-0x8]` at offset 6 (0x08000008):
    // Align(0x0800000c, 4) - 8 = 0x08000004 -> file offset 2..5 holding 0x40004801!
    // Pad to 16 bytes so halfword 0x4801 at offset 2 targets offset 10..13 in-image and is suppressed.
    const backwardBuf = Buffer.alloc(16, 0x00);
    backwardBuf.writeUInt16LE(0xbf00, 0x00);
    backwardBuf.writeUInt32LE(0x4000_4801, 0x02);
    backwardBuf.writeUInt16LE(0xf85f, 0x06);
    backwardBuf.writeUInt16LE(0x1008, 0x08);
    backwardBuf.writeUInt32LE(0x5000_0000, 0x0a);
    backwardBuf.writeUInt16LE(0xbf00, 0x0e);

    const backwardRes = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/thumb_back_base2.bin",
        sha256: "2".repeat(64),
        bytes: backwardBuf.length,
      },
      fileBytes: backwardBuf,
      architecture: "arm-thumb",
      baseAddressHex: "0x08000002",
      scanOffset: 0,
      maxScanBytes: 64,
      mmioOnly: false,
      svdSupplied: false,
    });
    expect(backwardRes.ok).toBe(true);
    if (!backwardRes.ok) return;
    expect(backwardRes.value.accesses).toHaveLength(1);
    expect(backwardRes.value.decoder).toMatchObject({
      suppressed_pool_slot_overlaps: 1,
    });
    expect(backwardRes.value.accesses[0]).toMatchObject({
      instruction_offset: 6,
      mnemonic: "ldr.w",
      source: expect.objectContaining({ pool_offset: 2 }),
      address: "0x40004801",
    });
  });

  it("discovers leading Xtensa literal pools without misaligning subsequent L32R instructions", () => {
    // Exact leading-pool fixture: 00 03 00 60 (0x60000300 at offset 0) + 21 ff ff (l32r a2, [0] at offset 4) + 0d f0 (ret.n)
    const leading = Uint8Array.from([
      0x00, 0x03, 0x00, 0x60, 0x21, 0xff, 0xff, 0x0d, 0xf0,
    ]);
    const leadRes = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/xtensa_leading.bin",
        sha256: "3".repeat(64),
        bytes: leading.length,
      },
      fileBytes: leading,
      architecture: "xtensa",
      baseAddressHex: "0x400d0000",
      scanOffset: 0,
      maxScanBytes: 64,
      mmioOnly: false,
      svdSupplied: false,
    });
    expect(leadRes.ok).toBe(true);
    if (!leadRes.ok) return;
    expect(leadRes.value.accesses).toHaveLength(1);
    expect(leadRes.value.accesses[0]).toMatchObject({
      instruction_offset: 4,
      instruction_address: "0x400d0004",
      mnemonic: "l32r",
      address_register: "a2",
      source: expect.objectContaining({
        pool_offset: 0,
        pool_address: "0x400d0000",
      }),
      address: "0x60000300",
      region_kind: "esp_peripheral",
    });

    // Multi-slot leading pool where slot 1 (0x3fffff01) resembles an L32R opcode:
    const xtensa = Buffer.alloc(16, 0x00);
    xtensa.writeUInt32LE(0x3ff4_4004, 0x00);
    xtensa.writeUInt32LE(0x3fff_ff01, 0x04);
    xtensa[0x08] = 0x0d;
    xtensa[0x09] = 0x23;
    xtensa[0x0a] = 0x41;
    xtensa[0x0b] = 0xfd;
    xtensa[0x0c] = 0xff;
    xtensa[0x0d] = 0x51;
    xtensa[0x0e] = 0xfd;
    xtensa[0x0f] = 0xff;

    const xtRes = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/esp32_irom.bin",
        sha256: "c".repeat(64),
        bytes: xtensa.length,
      },
      fileBytes: xtensa,
      architecture: "xtensa",
      baseAddressHex: "0x400d0000",
      scanOffset: 0,
      maxScanBytes: 64,
      mmioOnly: false,
      svdSupplied: false,
    });
    expect(xtRes.ok).toBe(true);
    if (!xtRes.ok) return;
    expect(xtRes.value.decoder).toMatchObject({
      suppressed_pool_slot_overlaps: 1,
    });
    expect(xtRes.value.decoder).toMatchObject({ resolved_pool_loads: 2 });
    expect(xtRes.value.accesses).toHaveLength(2);
  });

  it("preserves Xtensa L32R encoded as 21 36 01 at an address ending in 3", () => {
    // offset 0x44..0x48: pool word 0x60000300 (0x400d0044)
    // offset 0x3fb68..0x3fb6b: 3-byte `addi a2, a2, 0` (`22 c2 00`)
    // offset 0x3fb6b..0x3fb6e (address 0x4010fb6b, ending in 3 mod 4):
    //   `21 36 01` -> offset16 = 0x0136 = 310 -> signedWords = -65226 (-0x3fb28 bytes)
    //   Align(0x4010fb6b + 3, 4) = 0x4010fb6c -> 0x4010fb6c - 0x3fb28 = 0x400d0044 (offset 0x44 = 68)!
    const image = Buffer.alloc(0x3fb70, 0x00);
    image.writeUInt32LE(0x6000_0300, 0x44);
    image[0x3fb68] = 0x22;
    image[0x3fb69] = 0xc2;
    image[0x3fb6a] = 0x00;
    image[0x3fb6b] = 0x21;
    image[0x3fb6c] = 0x36;
    image[0x3fb6d] = 0x01;
    image[0x3fb6e] = 0x0d;
    image[0x3fb6f] = 0xf0;

    for (const scanOffset of [0x3fb68, 0x3fb6b]) {
      const res = scanFirmwareLiteralPools({
        artifact: {
          path: "/tmp/xtensa_entry_disp.bin",
          sha256: "4".repeat(64),
          bytes: image.length,
        },
        fileBytes: image,
        architecture: "xtensa",
        baseAddressHex: "0x400d0000",
        scanOffset,
        maxScanBytes: 32,
        mmioOnly: false,
        svdSupplied: false,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.accesses).toHaveLength(1);
      expect(res.value.accesses[0]).toMatchObject({
        instruction_offset: 0x3fb6b,
        instruction_address: "0x4010fb6b",
        mnemonic: "l32r",
        address_register: "a2",
        source: expect.objectContaining({ pool_offset: 0x44 }),
        address: "0x60000300",
      });
    }
  });

  it("checks mapped_image before conventions and does not invent Cortex-M claims for arm-a32", () => {
    // A32 image mapped at 0x40000000 loading in-image pointer 0x40000008 and unprofiled 0xe000ed00:
    const a32 = Buffer.alloc(16, 0x00);
    a32.writeUInt32LE(0x059f_2000, 0x00); // ldreq r2, [pc, #0x0] -> pool at 0x08 (0x40000008)
    a32.writeUInt32LE(0xe59f_3000, 0x04); // ldr r3, [pc, #0x0] -> pool at 0x0c (0x4000000c)
    a32.writeUInt32LE(0x4000_0008, 0x08);
    a32.writeUInt32LE(0xe000_ed00, 0x0c);

    const unprofiled = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/a32_ram.bin",
        sha256: "5".repeat(64),
        bytes: a32.length,
      },
      fileBytes: a32,
      architecture: "arm-a32",
      baseAddressHex: "0x40000000",
      scanOffset: 0,
      maxScanBytes: 64,
      mmioOnly: false,
      svdSupplied: false,
    });
    expect(unprofiled.ok).toBe(true);
    if (!unprofiled.ok) return;
    expect(unprofiled.value.accesses[0]).toMatchObject({
      source: expect.objectContaining({ disassembly: "ldreq r2, [pc, #0x0]" }),
      address: "0x40000008",
      region_kind: "mapped_image",
    });
    expect(unprofiled.value.accesses[1]).toMatchObject({
      address: "0xe000ed00",
      region_kind: "other",
      architectural_block: null,
    });

    // With explicit SVD, A32 attributes to peripheral_name:
    const a32Svd = parseSvdPeripheralSpans(`<device>
      <name>CustomSoC</name>
      <peripherals>
        <peripheral>
          <name>SYSCTL</name>
          <baseAddress>0xe000ed00</baseAddress>
          <addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock>
        </peripheral>
      </peripherals>
    </device>`);
    expect(a32Svd.ok).toBe(true);
    if (!a32Svd.ok) return;
    const profiled = classifyLoadedConstant({
      value: 0xe000_ed04,
      isa: "arm-a32",
      baseAddress: 0x4000_0000,
      fileBytes: 16,
      svdProfile: a32Svd.value,
    });
    expect(profiled).toEqual({
      regionKind: "svd_peripheral",
      svdAmbiguous: false,
      architecturalBlock: null,
      svdPeripheral: "SYSCTL",
      svdRegisterOffset: "0x4",
      mmioBaseAddress: 0xe000_ed00,
    });
  });

  it("resolves multi-hop SVD derivedFrom chains, leaves unknown extents unmatched, and preserves disjoint addressBlock gaps", () => {
    const complexSvd = `<device>
      <name>ComplexMCU</name>
      <peripherals>
        <peripheral>
          <name>TIM_BASE</name>
          <baseAddress>0x40000000</baseAddress>
          <addressBlock><offset>0x0</offset><size>0x1000</size><usage>registers</usage></addressBlock>
        </peripheral>
        <peripheral derivedFrom="TIM_BASE">
          <name>TIM_MID</name>
          <baseAddress>0x40002000</baseAddress>
        </peripheral>
        <peripheral derivedFrom="TIM_MID">
          <name>TIM_LEAF</name>
          <baseAddress>0x40004000</baseAddress>
        </peripheral>
        <peripheral>
          <name>NO_EXTENT</name>
          <baseAddress>0x40008000</baseAddress>
        </peripheral>
        <peripheral>
          <name>SPARSE_A</name>
          <baseAddress>0x50000000</baseAddress>
          <addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock>
          <addressBlock><offset>0x100</offset><size>0xf00</size><usage>reserved</usage></addressBlock>
          <addressBlock><offset>0x1000</offset><size>0x100</size><usage>registers</usage></addressBlock>
        </peripheral>
        <peripheral>
          <name>GAP_B</name>
          <baseAddress>0x50000800</baseAddress>
          <addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock>
        </peripheral>
      </peripherals>
    </device>`;

    const parsed = parseSvdPeripheralSpans(complexSvd);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const leafHit = classifyLoadedConstant({
      value: 0x4000_4800,
      isa: "arm-thumb",
      baseAddress: 0x0800_0000,
      fileBytes: 64,
      svdProfile: parsed.value,
    });
    expect(leafHit).toMatchObject({
      svdPeripheral: "TIM_LEAF",
      svdRegisterOffset: "0x800",
    });

    const unknownExtent = classifyLoadedConstant({
      value: 0x4000_8010,
      isa: "arm-thumb",
      baseAddress: 0x0800_0000,
      fileBytes: 64,
      svdProfile: parsed.value,
    });
    expect(unknownExtent).toMatchObject({
      svdPeripheral: null,
    });

    const inGapB = classifyLoadedConstant({
      value: 0x5000_0804,
      isa: "arm-thumb",
      baseAddress: 0x0800_0000,
      fileBytes: 64,
      svdProfile: parsed.value,
    });
    expect(inGapB).toMatchObject({
      svdPeripheral: "GAP_B",
      svdRegisterOffset: "0x4",
    });

    const unmappedGap = classifyLoadedConstant({
      value: 0x5000_0400,
      isa: "arm-thumb",
      baseAddress: 0x0800_0000,
      fileBytes: 64,
      svdProfile: parsed.value,
    });
    expect(unmappedGap.svdPeripheral).toBeNull();

    const secondBlockA = classifyLoadedConstant({
      value: 0x5000_1020,
      isa: "arm-thumb",
      baseAddress: 0x0800_0000,
      fileBytes: 64,
      svdProfile: parsed.value,
    });
    expect(secondBlockA).toMatchObject({
      svdPeripheral: "SPARSE_A",
      svdRegisterOffset: "0x1020",
    });
  });

  it("attributes ARMv7-M and ARMv8-M SCS register blocks (NVIC STIR, SAU, MPU, FPU) and leaves reserved PPB gaps unnamed", () => {
    const checkBlock = (addr: number) =>
      classifyLoadedConstant({
        value: addr,
        isa: "arm-thumb",
        baseAddress: 0x0800_0000,
        fileBytes: 64,
        svdProfile: EMPTY_SVD_PERIPHERAL_PROFILE,
      }).architecturalBlock;

    expect(checkBlock(0xe000_ef00)).toBe("NVIC");
    expect(checkBlock(0xe000_edd0)).toBe("SAU");
    expect(checkBlock(0xe000_ed90)).toBe("MPU");
    expect(checkBlock(0xe000_ef34)).toBe("FPU");
    expect(checkBlock(0xe000_ee00)).toBeNull();
    expect(checkBlock(0xe000_ef10)).toBeNull();
  });

  it("reports misaligned base_address and scan_offset as field-specific input issues", () => {
    const buf = Buffer.alloc(16, 0x00);
    const thumbOdd = scanFirmwareLiteralPools({
      artifact: { path: "/tmp/fw.bin", sha256: "0".repeat(64), bytes: 16 },
      fileBytes: buf,
      architecture: "arm-thumb",
      baseAddressHex: "0x08000001",
      scanOffset: 1,
      maxScanBytes: 16,
      mmioOnly: false,
      svdSupplied: false,
    });
    expect(thumbOdd.ok).toBe(false);
    if (thumbOdd.ok || !("issues" in thumbOdd.error)) return;
    expect(thumbOdd.error.issues.map((i) => i.path)).toEqual([
      ["base_address"],
      ["scan_offset"],
    ]);

    const a32Misaligned = scanFirmwareLiteralPools({
      artifact: { path: "/tmp/fw.bin", sha256: "0".repeat(64), bytes: 16 },
      fileBytes: buf,
      architecture: "arm-a32",
      baseAddressHex: "0x08000002",
      scanOffset: 0,
      maxScanBytes: 16,
      mmioOnly: false,
      svdSupplied: false,
    });
    expect(a32Misaligned.ok).toBe(false);
    if (a32Misaligned.ok || !("issues" in a32Misaligned.error)) return;
    expect(a32Misaligned.error.issues.map((i) => i.path)).toEqual([
      ["base_address"],
    ]);
  });

  it("recovers real Thumb loads after an earlier fake pool word is invalidated by a backward ldr.w", () => {
    // offset 0: 0x40004801 (halfword 0x4801 looks like `ldr r0, [pc, #0x4]` targeting 8..11)
    // offset 4: 0xf85f 0x1008 (`ldr.w r1, [pc, #-0x8]` targeting 0..3 -> proves 0..3 is pool data!)
    // offset 8: 0x4a01 (`ldr r2, [pc, #0x4]` targeting 16..19 -> real MMIO load!)
    // offset 16: 0x40011004 (USART1)
    const buf = Buffer.alloc(20, 0x00);
    buf.writeUInt32LE(0x4000_4801, 0x00);
    buf.writeUInt16LE(0xf85f, 0x04);
    buf.writeUInt16LE(0x1008, 0x06);
    buf.writeUInt16LE(0x4a01, 0x08);
    for (let p = 0x0a; p < 0x10; p += 2) buf.writeUInt16LE(0xbf00, p);
    buf.writeUInt32LE(0x4001_1004, 0x10);

    const res = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/thumb_backward_invalidate.bin",
        sha256: "7".repeat(64),
        bytes: buf.length,
      },
      fileBytes: buf,
      architecture: "arm-thumb",
      baseAddressHex: "0x08000000",
      scanOffset: 0,
      maxScanBytes: 64,
      mmioOnly: false,
      svdSupplied: false,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.decoder).toMatchObject({
      suppressed_pool_slot_overlaps: 1,
    });
    expect(res.value.accesses).toHaveLength(2);
    expect(res.value.accesses[0]).toMatchObject({
      instruction_offset: 4,
      mnemonic: "ldr.w",
      address_register: "r1",
      source: expect.objectContaining({ pool_offset: 0 }),
      address: "0x40004801",
    });
    expect(res.value.accesses[1]).toMatchObject({
      instruction_offset: 8,
      mnemonic: "ldr",
      address_register: "r2",
      source: expect.objectContaining({ pool_offset: 16 }),
      address: "0x40011004",
    });
  });

  it("prevents alternate Xtensa traces inside 3-byte instruction operands from overriding established L32R loads", () => {
    const bytes = Uint8Array.from([
      0x00, 0x03, 0x00, 0x60, 0x21, 0xff, 0xff, 0x22, 0x21, 0xff, 0xff, 0x08,
      0xf0, 0x08, 0x00, 0x0d, 0xf0,
    ]);
    const res = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/xtensa_operand_guard.bin",
        sha256: "8".repeat(64),
        bytes: bytes.length,
      },
      fileBytes: bytes,
      architecture: "xtensa",
      baseAddressHex: "0x400d0000",
      scanOffset: 4,
      maxScanBytes: 64,
      mmioOnly: false,
      svdSupplied: false,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.accesses).toHaveLength(1);
    expect(res.value.accesses[0]).toMatchObject({
      instruction_offset: 4,
      instruction_address: "0x400d0004",
      mnemonic: "l32r",
      address_register: "a2",
      source: expect.objectContaining({ pool_offset: 0 }),
      address: "0x60000300",
    });
  });

  it("preserves gapped SVD register arrays, detects duplicate-span peripheral ties, and bounds derivedFrom interval amplification", () => {
    const gappedAndTiedSvd = `<device>
      <name>TieAndGapMCU</name>
      <peripherals>
        <peripheral>
          <name>GAPPED_PERIPH</name>
          <baseAddress>0x40020000</baseAddress>
          <registers>
            <register>
              <name>CH%s_CR</name>
              <addressOffset>0x0</addressOffset>
              <size>32</size>
              <dim>2</dim>
              <dimIncrement>0x1000</dimIncrement>
            </register>
          </registers>
        </peripheral>
        <peripheral>
          <name>TIE_A</name>
          <baseAddress>0x40030000</baseAddress>
          <registers>
            <register><name>ALT0</name><addressOffset>0x0</addressOffset><size>32</size></register>
            <register><name>ALT1</name><addressOffset>0x0</addressOffset><size>32</size></register>
          </registers>
        </peripheral>
        <peripheral>
          <name>TIE_B</name>
          <baseAddress>0x40030000</baseAddress>
          <registers>
            <register><name>REG0</name><addressOffset>0x0</addressOffset><size>32</size></register>
          </registers>
        </peripheral>
      </peripherals>
    </device>`;

    const parsed = parseSvdPeripheralSpans(gappedAndTiedSvd);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // Element 0 (0x40020000) and element 1 (0x40021000) match, while unmapped gap 0x40020800 stays null.
    expect(
      classifyLoadedConstant({
        value: 0x4002_0000,
        isa: "arm-thumb",
        baseAddress: 0x0800_0000,
        fileBytes: 64,
        svdProfile: parsed.value,
      }).svdPeripheral,
    ).toBe("GAPPED_PERIPH");
    expect(
      classifyLoadedConstant({
        value: 0x4002_1000,
        isa: "arm-thumb",
        baseAddress: 0x0800_0000,
        fileBytes: 64,
        svdProfile: parsed.value,
      }).svdPeripheral,
    ).toBe("GAPPED_PERIPH");
    expect(
      classifyLoadedConstant({
        value: 0x4002_0800,
        isa: "arm-thumb",
        baseAddress: 0x0800_0000,
        fileBytes: 64,
        svdProfile: parsed.value,
      }).svdPeripheral,
    ).toBeNull();

    // Duplicate alternate registers in TIE_A must not hide competing equal-span TIE_B.
    expect(
      classifyLoadedConstant({
        value: 0x4003_0000,
        isa: "arm-thumb",
        baseAddress: 0x0800_0000,
        fileBytes: 64,
        svdProfile: parsed.value,
      }).svdPeripheral,
    ).toBeNull();

    // Derived peripheral amplification exceeding max_svd_nodes fails before allocating intervals and reports required count.
    const baseBlocks = Array.from(
      { length: 32 },
      (_, idx) =>
        `<addressBlock><offset>0x${(idx * 16).toString(16)}</offset><size>0x4</size><usage>registers</usage></addressBlock>`,
    ).join("");
    const derivedClones = Array.from(
      { length: 32 },
      (_, idx) =>
        `<peripheral derivedFrom="BASE_P"><name>CLONE_${String(idx)}</name><baseAddress>0x${(0x4000_0000 + (idx + 1) * 0x1000).toString(16)}</baseAddress></peripheral>`,
    ).join("");
    const amplifiedXml = `<device><peripherals><peripheral><name>BASE_P</name><baseAddress>0x40000000</baseAddress>${baseBlocks}</peripheral>${derivedClones}</peripherals></device>`;
    const amplifiedRes = parseSvdPeripheralSpans(amplifiedXml, 500);
    expect(amplifiedRes.ok).toBe(false);
    if (amplifiedRes.ok || amplifiedRes.error.failure.kind !== "limit") return;
    expect(amplifiedRes.error.failure.limit).toMatchObject({
      name: "max_svd_xml_nodes",
      maximum: 500,
      required: 33 * 32,
    });

    // Deep acyclic derivedFrom chain (15,000 hops, reverse-declared) resolves iteratively without stack overflow.
    const chainDepth = 15_000;
    const chainParts: string[] = [];
    for (let idx = chainDepth; idx >= 1; idx -= 1) {
      chainParts.push(
        `<peripheral derivedFrom="P_${String(idx - 1)}"><name>P_${String(idx)}</name><baseAddress>0x${(0x4000_0000 + idx * 0x10).toString(16)}</baseAddress></peripheral>`,
      );
    }
    chainParts.push(
      `<peripheral><name>P_0</name><baseAddress>0x40000000</baseAddress><addressBlock><offset>0x0</offset><size>0x4</size><usage>registers</usage></addressBlock></peripheral>`,
    );
    const deepChainRes = parseSvdPeripheralSpans(
      `<device><peripherals>${chainParts.join("")}</peripherals></device>`,
      200_000,
    );
    expect(deepChainRes.ok).toBe(true);
    if (!deepChainRes.ok) return;
    expect(
      classifyLoadedConstant({
        value: 0x4000_0000 + chainDepth * 0x10,
        isa: "arm-thumb",
        baseAddress: 0x0800_0000,
        fileBytes: 64,
        svdProfile: deepChainRes.value,
      }).svdPeripheral,
    ).toBe(`P_${String(chainDepth)}`);
  });

  it("counts compact self-targeting A32 literal loads and reports exact required bytes on max_representation_bytes refusal", () => {
    // 1024 words of 0xe51f0008 (`ldr r0, [pc, #-0x8]` targeting its own instruction word)
    const selfLoads = Buffer.alloc(1024 * 4);
    for (let off = 0; off < selfLoads.length; off += 4) {
      selfLoads.writeUInt32LE(0xe51f_0008, off);
    }
    const refused = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/self_loads.bin",
        sha256: "9".repeat(64),
        bytes: selfLoads.length,
      },
      fileBytes: selfLoads,
      architecture: "arm-a32",
      baseAddressHex: "0x08000000",
      scanOffset: 0,
      maxScanBytes: selfLoads.length,
      mmioOnly: false,
      maxRepresentationBytes: 4096,
      svdSupplied: false,
    });
    expect(refused.ok).toBe(false);
    if (
      refused.ok ||
      !("failure" in refused.error) ||
      refused.error.failure.kind !== "limit"
    ) {
      return;
    }
    // One 1024-byte report envelope plus 420 estimated bytes per access row.
    expect(refused.error.failure.limit).toMatchObject({
      name: "max_representation_bytes",
      maximum: 4096,
      required: 1024 + 1024 * 420,
    });
    // With mmio_only, the unclassified self-loads build no rows and fit.
    const mmioOnly = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/self_loads.bin",
        sha256: "9".repeat(64),
        bytes: selfLoads.length,
      },
      fileBytes: selfLoads,
      architecture: "arm-a32",
      baseAddressHex: "0x08000000",
      scanOffset: 0,
      maxScanBytes: selfLoads.length,
      mmioOnly: true,
      maxRepresentationBytes: 4096,
      svdSupplied: false,
    });
    expect(mmioOnly.ok && mmioOnly.value.accesses).toEqual([]);
    expect(mmioOnly.ok && mmioOnly.value.counts.candidate_accesses).toBe(1024);
  });

  it("decodes unaligned Thumb-2 and A32 literal loads, bounds Xtensa alternate-trace discovery, and checks representation expansion", () => {
    // 1. Thumb-2 `0xf8df 0x0002` at offset 0 loads the unaligned 32-bit word at offset 6 (`0x40011004`).
    const unalignedThumb = Buffer.alloc(12, 0x00);
    unalignedThumb.writeUInt16LE(0xf8df, 0x00);
    unalignedThumb.writeUInt16LE(0x0002, 0x02);
    unalignedThumb.writeUInt16LE(0xbf00, 0x04); // nop
    unalignedThumb.writeUInt32LE(0x4001_1004, 0x06); // unaligned pool word at offset 6..9
    const thumbRes = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/unaligned_thumb2.bin",
        sha256: "8".repeat(64),
        bytes: unalignedThumb.length,
      },
      fileBytes: unalignedThumb,
      architecture: "arm-thumb",
      baseAddressHex: "0x08000000",
      scanOffset: 0,
      maxScanBytes: unalignedThumb.length,
      mmioOnly: false,
      svdSupplied: false,
    });
    expect(thumbRes.ok).toBe(true);
    if (!thumbRes.ok) return;
    expect(thumbRes.value.decoder).toMatchObject({
      out_of_image_pool_targets: 0,
    });
    expect(thumbRes.value.accesses).toEqual([
      expect.objectContaining({
        instruction_offset: 0,
        mnemonic: "ldr.w",
        address_register: "r0",
        source: expect.objectContaining({
          pool_offset: 6,
          pool_address: "0x8000006",
        }),
        address: "0x40011004",
      }),
    ]);

    // 2. Repeating 8-byte Xtensa pattern `00 03 00 60 21 ff ff 0d` across 8 KiB shares one compact trace pool.
    const xtensaStress = Buffer.alloc(8192);
    const pat = Buffer.from([0x00, 0x03, 0x00, 0x60, 0x21, 0xff, 0xff, 0x0d]);
    for (let p = 0; p < xtensaStress.length; p += 8) {
      pat.copy(xtensaStress, p);
    }
    const xtensaRes = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/xtensa_traces.bin",
        sha256: "7".repeat(64),
        bytes: xtensaStress.length,
      },
      fileBytes: xtensaStress,
      architecture: "xtensa",
      baseAddressHex: "0x400d0000",
      scanOffset: 0,
      maxScanBytes: xtensaStress.length,
      mmioOnly: false,
      svdSupplied: false,
    });
    expect(xtensaRes.ok).toBe(true);

    // 3. Repeated long SVD peripheral name across multiple loads fails max_representation_bytes before Reference allocation.
    const bigName = "PERIPH_".repeat(512);
    const svdParsed = parseSvdPeripheralSpans(
      `<device><peripherals><peripheral><name>${bigName}</name><baseAddress>0x40011000</baseAddress><addressBlock><offset>0x0</offset><size>0x10</size><usage>registers</usage></addressBlock></peripheral></peripherals></device>`,
    );
    expect(svdParsed.ok).toBe(true);
    if (!svdParsed.ok) return;
    const repRefused = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/unaligned_thumb2.bin",
        sha256: "8".repeat(64),
        bytes: unalignedThumb.length,
      },
      fileBytes: unalignedThumb,
      architecture: "arm-thumb",
      baseAddressHex: "0x08000000",
      scanOffset: 0,
      maxScanBytes: unalignedThumb.length,
      mmioOnly: false,
      maxRepresentationBytes: 2048,
      svdSupplied: true,
      svdProfile: svdParsed.value,
    });
    expect(repRefused.ok).toBe(false);
    if (
      repRefused.ok ||
      !("failure" in repRefused.error) ||
      repRefused.error.failure.kind !== "limit"
    ) {
      return;
    }
    expect(repRefused.error.failure.limit).toMatchObject({
      name: "max_representation_bytes",
      maximum: 2048,
    });
    expect(Number(repRefused.error.failure.limit.required)).toBeGreaterThan(
      3 * bigName.length,
    );
  });

  it("walks nested and arrayed SVD register clusters, rejects duplicate peripheral names, and sweeps dense equal-span overlaps linearly", () => {
    const clusterSvd = `<device>
      <name>ClusteredSoC</name>
      <peripherals>
        <peripheral>
          <name>DMA_CTRL</name>
          <baseAddress>0x1c200000</baseAddress>
          <registers>
            <cluster>
              <name>CH%s</name>
              <addressOffset>0x100</addressOffset>
              <size>16</size>
              <dim>2</dim>
              <dimIncrement>0x20</dimIncrement>
              <register>
                <name>CFG</name>
                <addressOffset>0x04</addressOffset>
              </register>
              <cluster>
                <name>SUB</name>
                <addressOffset>0x08</addressOffset>
                <register>
                  <name>ADDR</name>
                  <addressOffset>0x04</addressOffset>
                  <size>32</size>
                </register>
              </cluster>
            </cluster>
          </registers>
        </peripheral>
      </peripherals>
    </device>`;
    const clusterParsed = parseSvdPeripheralSpans(clusterSvd);
    expect(clusterParsed.ok).toBe(true);
    if (!clusterParsed.ok) return;

    const classifyA32 = (addr: number) =>
      classifyLoadedConstant({
        value: addr,
        isa: "arm-a32",
        baseAddress: 0x0000_0000,
        fileBytes: 64,
        svdProfile: clusterParsed.value,
      });

    expect(classifyA32(0x1c20_0104)).toMatchObject({
      regionKind: "svd_peripheral",
      svdPeripheral: "DMA_CTRL",
      svdRegisterOffset: "0x104",
    });
    expect(classifyA32(0x1c20_0106).svdPeripheral).toBeNull();
    expect(classifyA32(0x1c20_010c)).toMatchObject({
      regionKind: "svd_peripheral",
      svdPeripheral: "DMA_CTRL",
      svdRegisterOffset: "0x10c",
    });
    expect(classifyA32(0x1c20_0124)).toMatchObject({
      svdPeripheral: "DMA_CTRL",
      svdRegisterOffset: "0x124",
    });
    expect(classifyA32(0x1c20_012c)).toMatchObject({
      svdPeripheral: "DMA_CTRL",
      svdRegisterOffset: "0x12c",
    });

    const dupNameSvd = `<device><peripherals>
      <peripheral><name>DUP_P</name><baseAddress>0x40000000</baseAddress><addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral>
      <peripheral><name>DUP_P</name><baseAddress>0x40000004</baseAddress><addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral>
    </peripherals></device>`;
    const dupRes = parseSvdPeripheralSpans(dupNameSvd);
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) {
      expect(dupRes.error.failure.kind).toBe("malformed");
    }

    // Multiple peripherals whose <cluster><dim> arrays fit individually (300 < 500)
    // but exceed max_svd_xml_nodes (500) in aggregate fail before descriptor allocation.
    const multiClusterPeriphs = Array.from(
      { length: 4 },
      (_, i) =>
        `<peripheral><name>CL_${String(i)}</name><baseAddress>0x${(0x4000_0000 + i * 0x10000).toString(16)}</baseAddress><registers><cluster><name>C%s</name><addressOffset>0x0</addressOffset><dim>200</dim><dimIncrement>0x8</dimIncrement><register><name>R0</name><addressOffset>0x0</addressOffset><size>32</size></register></cluster></registers></peripheral>`,
    ).join("");
    const multiClusterRes = parseSvdPeripheralSpans(
      `<device><peripherals>${multiClusterPeriphs}</peripherals></device>`,
      500,
    );
    expect(multiClusterRes.ok).toBe(false);
    if (!multiClusterRes.ok && multiClusterRes.error.failure.kind === "limit") {
      expect(multiClusterRes.error.failure.limit).toMatchObject({
        name: "max_svd_xml_nodes",
        maximum: 500,
      });
    }

    // 5,000 overlapping equal-width (0x100000) blocks spaced 4 bytes apart sweep in linearithmic time.
    const densePeriphs = Array.from(
      { length: 5_000 },
      (_, i) =>
        `<peripheral><name>OV_${String(i)}</name><baseAddress>0x${(0x4000_0000 + i * 4).toString(16)}</baseAddress><addressBlock><offset>0x0</offset><size>0x100000</size><usage>registers</usage></addressBlock></peripheral>`,
    ).join("");
    const started = performance.now();
    const denseRes = parseSvdPeripheralSpans(
      `<device><peripherals>${densePeriphs}</peripherals></device>`,
      200_000,
    );
    const elapsedMs = performance.now() - started;
    expect(denseRes.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(1500);
    if (!denseRes.ok) return;
    expect(
      classifyLoadedConstant({
        value: 0x4000_0000,
        isa: "arm-thumb",
        baseAddress: 0x0800_0000,
        fileBytes: 64,
        svdProfile: denseRes.value,
      }).svdPeripheral,
    ).toBe("OV_0");
    expect(
      classifyLoadedConstant({
        value: 0x4000_0008,
        isa: "arm-thumb",
        baseAddress: 0x0800_0000,
        fileBytes: 64,
        svdProfile: denseRes.value,
      }).svdPeripheral,
    ).toBeNull();

    // 4. Empty child elements inside a large dim cluster are pruned once at template creation without 90,000x re-walks.
    const emptyClusters = "<cluster/>".repeat(10_000);
    const highDimEmptySvd = `<device><peripherals><peripheral><name>EMPTY_CL</name><baseAddress>0x40000000</baseAddress><registers><cluster><name>OUTER%s</name><addressOffset>0x0</addressOffset><dim>90000</dim><dimIncrement>0x4</dimIncrement>${emptyClusters}</cluster></registers></peripheral></peripherals></device>`;
    const emptyStart = performance.now();
    const emptyRes = parseSvdPeripheralSpans(highDimEmptySvd, 200_000);
    expect(emptyRes.ok).toBe(true);
    expect(performance.now() - emptyStart).toBeLessThan(500);

    // 5. Derived peripheral overriding a parent register without <size> inherits parent <size> and replaces the overridden register.
    const inheritedSizeSvd = `<device><peripherals>
      <peripheral><name>BASE</name><baseAddress>0x40010000</baseAddress><size>32</size><registers>
        <register><name>R0</name><addressOffset>0x0</addressOffset></register>
        <register><name>R1</name><addressOffset>0x4</addressOffset></register>
      </registers></peripheral>
      <peripheral derivedFrom="BASE"><name>CHILD</name><baseAddress>0x40020000</baseAddress><registers>
        <register><name>R0</name><addressOffset>0x100</addressOffset></register>
      </registers></peripheral>
    </peripherals></device>`;
    const inhRes = parseSvdPeripheralSpans(inheritedSizeSvd);
    expect(inhRes.ok).toBe(true);
    if (inhRes.ok) {
      expect(
        classifyLoadedConstant({
          value: 0x4002_0100,
          isa: "arm-thumb",
          baseAddress: 0x0800_0000,
          fileBytes: 64,
          svdProfile: inhRes.value,
        }),
      ).toMatchObject({
        svdPeripheral: "CHILD",
        svdRegisterOffset: "0x100",
      });
      expect(
        classifyLoadedConstant({
          value: 0x4002_0004,
          isa: "arm-thumb",
          baseAddress: 0x0800_0000,
          fileBytes: 64,
          svdProfile: inhRes.value,
        }),
      ).toMatchObject({
        svdPeripheral: "CHILD",
        svdRegisterOffset: "0x4",
      });
      expect(
        classifyLoadedConstant({
          value: 0x4002_0000,
          isa: "arm-thumb",
          baseAddress: 0x0800_0000,
          fileBytes: 64,
          svdProfile: inhRes.value,
        }).svdPeripheral,
      ).toBeNull();
    }

    // 6. Xtensa leading-zero instructions (`isync` 00 20 00) immediately after `ret.n` (0d f0) preserve byte framing for subsequent `l32r`.
    const xtensaAfterRet = Buffer.from([
      0x00, 0x03, 0x00, 0x60, 0x0d, 0xf0, 0x00, 0x20, 0x00, 0x21, 0xfd, 0xff,
      0x0d, 0xf0,
    ]);
    const xtensaAfterRetRes = scanFirmwareLiteralPools({
      artifact: {
        path: "/tmp/xtensa_isync.bin",
        sha256: "9".repeat(64),
        bytes: xtensaAfterRet.length,
      },
      fileBytes: xtensaAfterRet,
      architecture: "xtensa",
      baseAddressHex: "0x400d0000",
      scanOffset: 4,
      maxScanBytes: xtensaAfterRet.length,
      mmioOnly: false,
      svdSupplied: false,
    });
    expect(xtensaAfterRetRes.ok).toBe(true);
    if (xtensaAfterRetRes.ok) {
      expect(xtensaAfterRetRes.value.accesses).toEqual([
        expect.objectContaining({
          instruction_offset: 9,
          mnemonic: "l32r",
          address_register: "a2",
          source: expect.objectContaining({ pool_offset: 0 }),
          address: "0x60000300",
        }),
      ]);
    }

    // 7. Contiguous register array (dim: 1024, dimIncrement: 4 on 32-bit register) collapses to 1 interval and succeeds under max_svd_nodes: 64.
    const compactRegArraySvd = `<device><peripherals><peripheral><name>COMPACT_ARR</name><baseAddress>0x40030000</baseAddress><size>32</size><registers><register><name>BUF%s</name><addressOffset>0x0</addressOffset><dim>1024</dim><dimIncrement>4</dimIncrement></register></registers></peripheral></peripherals></device>`;
    const compactArrRes = parseSvdPeripheralSpans(compactRegArraySvd, 64);
    expect(compactArrRes.ok).toBe(true);
    if (compactArrRes.ok) {
      expect(compactArrRes.value.intervals).toHaveLength(1);
    }

    // 8. Reverse-declared 4,000-deep derivedFrom chain adding 1 distinct register per peripheral shares persistent links without O(N^2) heap copies and refuses promptly.
    const chainPeriphs = Array.from({ length: 4_000 }, (_, i) => {
      const derived = i < 3_999 ? ` derivedFrom="CH_${String(i + 1)}"` : "";
      return `<peripheral${derived}><name>CH_${String(i)}</name><baseAddress>0x${(0x5000_0000 + i * 0x1000).toString(16)}</baseAddress><size>32</size><registers><register><name>R_${String(i)}</name><addressOffset>0x${(i * 4).toString(16)}</addressOffset></register></registers></peripheral>`;
    }).join("");
    const chainStart = performance.now();
    const chainRes = parseSvdPeripheralSpans(
      `<device><peripherals>${chainPeriphs}</peripherals></device>`,
      200_000,
    );
    expect(chainRes.ok).toBe(false);
    expect(performance.now() - chainStart).toBeLessThan(1000);

    // 9. 12,000-peripheral derivedFrom chain repeatedly overriding the same register "R" replaces shadowed nodes in O(log K) and completes in linearithmic time.
    const overrideChainPeriphs = Array.from({ length: 12_000 }, (_, i) => {
      const derived = i > 0 ? ` derivedFrom="OV_R_${String(i - 1)}"` : "";
      return `<peripheral${derived}><name>OV_R_${String(i)}</name><baseAddress>0x${(0x6000_0000 + i * 0x10).toString(16)}</baseAddress><size>32</size><registers><register><name>R</name><addressOffset>0x4</addressOffset></register></registers></peripheral>`;
    }).join("");
    const ovStart = performance.now();
    const ovChainRes = parseSvdPeripheralSpans(
      `<device><peripherals>${overrideChainPeriphs}</peripherals></device>`,
      200_000,
    );
    expect(ovChainRes.ok).toBe(true);
    if (ovChainRes.ok) {
      expect(ovChainRes.value.intervals).toHaveLength(12_000);
    }
    expect(performance.now() - ovStart).toBeLessThan(5000);

    // 10. Adversarial register names chosen so legacy FNV-1a treap priorities decreased monotonically
    // stay logarithmically balanced in the persistent AVL tree and enforce pre-allocation max_svd_nodes.
    const legacyHash = (key: string): number => {
      let h = 0x811c_9dc5;
      for (let i = 0; i < key.length; i += 1) {
        h ^= key.charCodeAt(i);
        h = Math.imul(h, 0x0100_0193);
      }
      h ^= h >>> 16;
      h = Math.imul(h, 0x85eb_ca6b);
      h ^= h >>> 13;
      return h >>> 0;
    };
    const adversarialNames: string[] = [];
    let bestPrio = 0xffff_ffff;
    for (let idx = 0; adversarialNames.length < 300; idx += 1) {
      const prefix = `A${String(adversarialNames.length).padStart(4, "0")}_`;
      let probe = 0;
      let chosen = `${prefix}0`;
      let chosenPrio = legacyHash(`N:${chosen}`);
      while (chosenPrio >= bestPrio && probe < 2048) {
        probe += 1;
        const cand = `${prefix}${String(probe)}`;
        const p = legacyHash(`N:${cand}`);
        if (p < bestPrio) {
          chosen = cand;
          chosenPrio = p;
          break;
        }
      }
      if (chosenPrio < bestPrio) {
        bestPrio = chosenPrio;
      }
      adversarialNames.push(chosen);
      if (idx > 5_000) break;
    }
    const advPeriphs = adversarialNames
      .map((regName, i) => {
        const derived =
          i < adversarialNames.length - 1
            ? ` derivedFrom="ADV_${String(i + 1)}"`
            : "";
        return `<peripheral${derived}><name>ADV_${String(i)}</name><baseAddress>0x${(0x7000_0000 + i * 0x1000).toString(16)}</baseAddress><size>32</size><registers><register><name>${regName}</name><addressOffset>0x${(i * 4).toString(16)}</addressOffset></register></registers></peripheral>`;
      })
      .join("");
    const advXml = `<device><peripherals>${advPeriphs}</peripherals></device>`;
    const advPreAllocRefused = parseSvdPeripheralSpans(advXml, 2_500);
    expect(advPreAllocRefused.ok).toBe(false);
    if (
      !advPreAllocRefused.ok &&
      advPreAllocRefused.error.failure.kind === "limit"
    ) {
      expect(advPreAllocRefused.error.failure.limit.name).toBe(
        "max_svd_xml_nodes",
      );
    }
    const advAccepted = parseSvdPeripheralSpans(advXml, 60_000);
    expect(advAccepted.ok).toBe(true);
    if (advAccepted.ok) {
      expect(advAccepted.value.peripheralCount).toBe(300);
    }

    // 11. Register-level derivedFrom inherits narrower bit-widths before applying 32-bit defaults,
    // unresolved derivedFrom leaves extents unmatched, and child <registers> preserve inherited <addressBlock> spans.
    const regAndBlockInhXml = `<device>
      <size>32</size>
      <peripherals>
        <peripheral>
          <name>NARROW_REGS</name>
          <baseAddress>0x40040000</baseAddress>
          <registers>
            <register><name>R0</name><addressOffset>0x0</addressOffset><size>8</size></register>
            <register derivedFrom="R0"><name>R1</name><addressOffset>0x20</addressOffset></register>
            <register derivedFrom="MISSING_TEMPLATE"><name>R_BAD</name><addressOffset>0x30</addressOffset></register>
          </registers>
        </peripheral>
        <peripheral>
          <name>BLOCK_BASE</name>
          <baseAddress>0x40050000</baseAddress>
          <addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock>
        </peripheral>
        <peripheral derivedFrom="BLOCK_BASE">
          <name>BLOCK_CHILD</name>
          <baseAddress>0x40060000</baseAddress>
          <registers>
            <register><name>EXTRA_REG</name><addressOffset>0x20</addressOffset><size>32</size></register>
          </registers>
        </peripheral>
      </peripherals>
    </device>`;
    const regAndBlockRes = parseSvdPeripheralSpans(regAndBlockInhXml);
    expect(regAndBlockRes.ok).toBe(true);
    if (regAndBlockRes.ok) {
      const checkAddr = (value: number) =>
        classifyLoadedConstant({
          value,
          isa: "arm-thumb",
          baseAddress: 0x0800_0000,
          fileBytes: 64,
          svdProfile: regAndBlockRes.value,
        });
      expect(checkAddr(0x4004_0020)).toMatchObject({
        svdPeripheral: "NARROW_REGS",
        svdRegisterOffset: "0x20",
      });
      expect(checkAddr(0x4004_0021).svdPeripheral).toBeNull();
      expect(checkAddr(0x4004_0023).svdPeripheral).toBeNull();
      expect(checkAddr(0x4004_0030).svdPeripheral).toBeNull();
      expect(checkAddr(0x4006_0040)).toMatchObject({
        svdPeripheral: "BLOCK_CHILD",
        svdRegisterOffset: "0x40",
      });
    }
  });

  it("keeps literal-pool constants that competing equal-width SVD peripherals cover, unnamed with an anomaly", () => {
    // A32 `ldr r0, [pc, #0]` at 0 loads the word at 8 (0x1c200004).
    const image = Buffer.alloc(12, 0x00);
    image.writeUInt32LE(0xe59f_0000, 0);
    image.writeUInt32LE(0xe1a0_0000, 4);
    image.writeUInt32LE(0x1c20_0004, 8);
    const block = (name: string) =>
      `<peripheral><name>${name}</name><baseAddress>0x1c200000</baseAddress><addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral>`;
    const scan = (peripherals: string) => {
      const svd = parseSvdPeripheralSpans(
        `<device><peripherals>${peripherals}</peripherals></device>`,
      );
      if (!svd.ok) throw new Error("expected SVD");
      const res = scanFirmwareLiteralPools({
        artifact: { path: "/tmp/a32.bin", sha256: "c".repeat(64), bytes: 12 },
        fileBytes: image,
        architecture: "arm-a32",
        baseAddressHex: "0x00000000",
        scanOffset: 0,
        maxScanBytes: 12,
        mmioOnly: true,
        svdSupplied: true,
        svdProfile: svd.value,
      });
      if (!res.ok) throw new Error("expected scan");
      return res.value;
    };
    const named = scan(block("TIMER0"));
    expect(named.accesses).toMatchObject([
      { address: "0x1c200004", peripheral_name: "TIMER0" },
    ]);
    expect(named.anomalies).toEqual([]);

    const ambiguous = scan(block("TIMER0") + block("TIMER1"));
    expect(ambiguous.accesses).toMatchObject([
      {
        address: "0x1c200004",
        region_kind: "svd_peripheral",
        peripheral_name: null,
        register_offset: null,
      },
    ]);
    expect(ambiguous.anomalies).toEqual([
      "Loaded constant 0x1c200004 lies in more than one equal-width CMSIS-SVD peripheral; peripheral_name remains null.",
    ]);
    expect(ambiguous.peripheral_groups).toMatchObject([
      {
        base_address: "0x1c200000",
        region_kind: "svd_peripheral",
        basis: "explicit_profile",
      },
    ]);
    expect(ambiguous.svd_profile.matched_access_count).toBe(0);
  });

  it("splits one page into a group per region kind when SVD covers only part of it", () => {
    // Thumb `ldr r0, [pc, #4]` and `ldr r1, [pc, #8]` load 0x40000004 and 0x40000104.
    const image = Buffer.alloc(16, 0x00);
    image.writeUInt16LE(0x4801, 0);
    image.writeUInt16LE(0x4902, 2);
    image.writeUInt16LE(0xbf00, 4);
    image.writeUInt16LE(0xbf00, 6);
    image.writeUInt32LE(0x4000_0004, 8);
    image.writeUInt32LE(0x4000_0104, 12);
    const block = (name: string) =>
      `<peripheral><name>${name}</name><baseAddress>0x40000000</baseAddress><addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral>`;
    const svd = parseSvdPeripheralSpans(
      `<device><peripherals>${block("TIM2")}${block("TIM3")}</peripherals></device>`,
    );
    if (!svd.ok) throw new Error("expected SVD");
    const res = scanFirmwareLiteralPools({
      artifact: { path: "/tmp/thumb.bin", sha256: "f".repeat(64), bytes: 16 },
      fileBytes: image,
      architecture: "arm-thumb",
      baseAddressHex: "0x08000000",
      scanOffset: 0,
      maxScanBytes: 16,
      mmioOnly: true,
      svdSupplied: true,
      svdProfile: svd.value,
    });
    if (!res.ok) throw new Error("expected scan");
    expect(res.value.accesses.map((row) => row.region_kind)).toEqual([
      "svd_peripheral",
      "cortex_m_peripheral",
    ]);
    expect(res.value.peripheral_groups).toMatchObject([
      {
        base_address: "0x40000000",
        region_kind: "cortex_m_peripheral",
        basis: "address_map_convention",
        distinct_addresses: ["0x40000104"],
      },
      {
        base_address: "0x40000000",
        region_kind: "svd_peripheral",
        basis: "explicit_profile",
        distinct_addresses: ["0x40000004"],
      },
    ]);
  });
});
