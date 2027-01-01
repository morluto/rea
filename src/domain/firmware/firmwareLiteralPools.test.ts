import { describe, expect, it } from "vitest";

import { parseFirmwareMmioSynthesis } from "./firmwareMmioSynthesisParser.js";
import { completeSteps } from "../../../tests/support/completeSteps.js";
import { expectResultValue } from "../../../tests/support/expectResultValue.js";
import {
  classifyLoadedConstant,
  EMPTY_SVD_PERIPHERAL_PROFILE,
  findSvdMatch,
  parseSvdPeripheralSpansSteps,
  type SvdPeripheralProfile,
} from "./firmwareLiteralPoolRegions.js";
import {
  scanFirmwareLiteralPoolsSteps,
  type ScanFirmwareLiteralPoolsOptions,
} from "./firmwareLiteralPoolScanner.js";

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

const tryScan = (
  architecture: ScanFirmwareLiteralPoolsOptions["architecture"],
  baseAddressHex: string,
  fileBytes: Uint8Array,
  options: Partial<ScanFirmwareLiteralPoolsOptions> = {},
) =>
  completeSteps(
    scanFirmwareLiteralPoolsSteps({
      artifact: {
        path: "/fw/image.bin",
        sha256: "a".repeat(64),
        bytes: fileBytes.length,
      },
      fileBytes,
      architecture,
      baseAddressHex,
      scanOffset: 0,
      maxScanBytes: fileBytes.length,
      mmioOnly: false,
      svdSupplied: options.svdProfile !== undefined,
      ...options,
    }),
  );

const scan = (...input: Parameters<typeof tryScan>) =>
  expectResultValue(tryScan(...input));

const parseSvdPeripheralSpans = (
  ...input: Parameters<typeof parseSvdPeripheralSpansSteps>
) => completeSteps(parseSvdPeripheralSpansSteps(...input));

const spans = (...input: Parameters<typeof parseSvdPeripheralSpans>) =>
  expectResultValue(parseSvdPeripheralSpans(...input));

const device = (peripherals: string): string =>
  `<device><peripherals>${peripherals}</peripherals></device>`;

const blockPeripheral = (name: string, base: number, size = 0x100): string =>
  `<peripheral><name>${name}</name><baseAddress>0x${base.toString(16)}</baseAddress><addressBlock><offset>0x0</offset><size>0x${size.toString(16)}</size><usage>registers</usage></addressBlock></peripheral>`;

const limitFailure = (limit: Record<string, unknown>) => ({
  ok: false,
  error: { failure: { kind: "limit", limit } },
});

const image = (
  length: number,
  halfWords: Readonly<Record<number, number>>,
  words: Readonly<Record<number, number>>,
): Buffer => {
  const bytes = Buffer.alloc(length);
  for (const [offset, value] of Object.entries(halfWords))
    bytes.writeUInt16LE(value, Number(offset));
  for (const [offset, value] of Object.entries(words))
    bytes.writeUInt32LE(value, Number(offset));
  return bytes;
};

const classifyThumbConstant = (
  value: number,
  svdProfile: SvdPeripheralProfile,
) =>
  classifyLoadedConstant({
    value,
    isa: "arm-thumb",
    baseAddress: 0x0800_0000,
    fileBytes: 64,
    svdProfile,
  });

const peripheralAt = (value: number, profile: SvdPeripheralProfile) =>
  classifyThumbConstant(value, profile).svdPeripheral;

describe("literal load decoding", () => {
  it("decodes Thumb-1 LDR and Thumb-2 LDR.W loads, attributes SCB.VTOR and SVD peripherals, and skips forward pool data words", () => {
    const nop = 0xbf00;
    const report = scan(
      "arm-thumb",
      "0x08000000",
      image(
        32,
        {
          0x00: 0x4804,
          0x02: nop,
          0x04: 0xf8df,
          0x06: 0x4010,
          0x08: 0x4904,
          0x0a: nop,
          0x0c: nop,
          0x0e: nop,
          0x10: nop,
          0x12: nop,
        },
        { 0x14: 0xe000_ed08, 0x18: 0x4001_1004, 0x1c: 0x4000_440c },
      ),
      { svdProfile: spans(SAMPLE_SVD) },
    );
    expect(report.decoder).toMatchObject({ resolved_pool_loads: 3 });
    expect(report.counts.mmio_accesses).toBe(3);
    expect(report.svd_profile.matched_access_count).toBe(2);
    expect(report.accesses).toMatchObject([
      {
        instruction_address: "0x8000000",
        mnemonic: "ldr",
        address_register: "r0",
        address: "0xe000ed08",
        region_kind: "cortex_m_ppb_scs",
        architectural_block: "SCB.VTOR",
      },
      {
        instruction_address: "0x8000004",
        mnemonic: "ldr.w",
        address_register: "r4",
        address: "0x40011004",
        region_kind: "cortex_m_peripheral",
        peripheral_name: "USART1",
        register_offset: "0x4",
      },
      {
        instruction_address: "0x8000008",
        peripheral_name: "USART2",
        register_offset: "0xc",
      },
    ]);
    expect(report.peripheral_groups).toMatchObject([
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

  it.each([
    {
      name: "forward",
      bytes: image(
        16,
        { 0x00: 0x4800, 0x06: 0x4770 },
        { 0x02: 0x4000_4801, 0x0a: 0x5000_0000 },
      ),
      access: { instruction_offset: 0, instruction_address: "0x8000002" },
    },
    {
      name: "backward",
      bytes: image(
        16,
        { 0x00: 0xbf00, 0x06: 0xf85f, 0x08: 0x1008, 0x0e: 0xbf00 },
        { 0x02: 0x4000_4801, 0x0a: 0x5000_0000 },
      ),
      access: { instruction_offset: 6, mnemonic: "ldr.w" },
    },
  ])(
    "suppresses pool halfwords of a $name load when the arm-thumb base_address ends in 2",
    ({ bytes, access }) => {
      const report = scan("arm-thumb", "0x08000002", bytes);
      expect(report.decoder).toMatchObject({
        suppressed_pool_slot_overlaps: 1,
      });
      expect(report.accesses).toMatchObject([
        {
          ...access,
          source: { pool_offset: 2, pool_address: "0x8000004" },
          address: "0x40004801",
        },
      ]);
    },
  );

  it("recovers real Thumb loads after an earlier fake pool word is invalidated by a backward ldr.w", () => {
    const report = scan(
      "arm-thumb",
      "0x08000000",
      image(
        20,
        {
          0x04: 0xf85f,
          0x06: 0x1008,
          0x08: 0x4a01,
          0x0a: 0xbf00,
          0x0c: 0xbf00,
          0x0e: 0xbf00,
        },
        { 0x00: 0x4000_4801, 0x10: 0x4001_1004 },
      ),
    );
    expect(report.decoder).toMatchObject({ suppressed_pool_slot_overlaps: 1 });
    expect(report.accesses).toMatchObject([
      {
        instruction_offset: 4,
        mnemonic: "ldr.w",
        address_register: "r1",
        source: { pool_offset: 0 },
        address: "0x40004801",
      },
      {
        instruction_offset: 8,
        mnemonic: "ldr",
        address_register: "r2",
        source: { pool_offset: 16 },
        address: "0x40011004",
      },
    ]);
  });

  const unalignedThumb = image(
    12,
    { 0x00: 0xf8df, 0x02: 0x0002, 0x04: 0xbf00 },
    { 0x06: 0x4001_1004 },
  );

  it("decodes an unaligned Thumb-2 literal load", () => {
    const report = scan("arm-thumb", "0x08000000", unalignedThumb);
    expect(report.decoder).toMatchObject({ out_of_image_pool_targets: 0 });
    expect(report.accesses).toMatchObject([
      {
        instruction_offset: 0,
        mnemonic: "ldr.w",
        address_register: "r0",
        source: { pool_offset: 6, pool_address: "0x8000006" },
        address: "0x40011004",
      },
    ]);
  });

  it("charges a long SVD peripheral name to max_representation_bytes", () => {
    const name = "PERIPH_".repeat(512);
    const refused = tryScan("arm-thumb", "0x08000000", unalignedThumb, {
      maxRepresentationBytes: 2048,
      svdProfile: spans(device(blockPeripheral(name, 0x4001_1000, 0x10))),
    });
    expect(refused).toMatchObject(
      limitFailure({
        name: "max_representation_bytes",
        maximum: 2048,
        required:
          1024 +
          420 +
          320 +
          (16 + 6) * 22 +
          2 * Buffer.byteLength(JSON.stringify(name)),
      }),
    );
  });

  it("accounts for the complete serialized report even without accesses", () => {
    const bytes = Buffer.alloc(8);
    const artifact = {
      path: "/" + ('"'.repeat(210) + "/").repeat(10) + "empty.bin",
      sha256: "a".repeat(64),
      bytes: bytes.length,
    };
    const limits = (maxRepresentationBytes: number) => ({
      artifact,
      maxRepresentationBytes,
    });
    const readers = [
      (maximum: number) =>
        tryScan("arm-thumb", "0x00000000", bytes, limits(maximum)),
      (maximum: number) =>
        parseFirmwareMmioSynthesis({
          ...limits(maximum),
          architecture: "riscv32",
          baseAddressHex: "0x00000000",
          scanOffset: 0,
          maxScanBytes: bytes.length,
          maxWindowInstructions: 16,
          mmioOnly: true,
          scanBytes: bytes,
          svdSupplied: false,
          svdPeripherals: [],
          svdSkipped: [],
        }),
    ];
    for (const read of readers) {
      const baseline = read(65536);
      if (!baseline.ok)
        throw new Error("Expected an admitted report", {
          cause: baseline.error,
        });
      const report = baseline.value;
      expect(report.accesses).toEqual([]);
      const required = Buffer.byteLength(JSON.stringify(report));
      expect(required).toBeGreaterThan(4096);
      for (const maximum of [4096, required - 1]) {
        expect(read(maximum)).toMatchObject(
          limitFailure({ name: "max_representation_bytes", maximum, required }),
        );
      }
      expect(read(required)).toEqual(baseline);
    }
  });

  it("admits the two emitted copies of an escaped peripheral name at the exact JSON limit", () => {
    const name = '"'.repeat(40_000);
    const svdProfile = spans(device(blockPeripheral(name, 0x4001_1000, 0x10)));
    const read = (maxRepresentationBytes: number) =>
      tryScan("arm-thumb", "0x08000000", unalignedThumb, {
        maxRepresentationBytes,
        svdProfile,
      });
    const expected = expectResultValue(read(200_000));
    expect(expected.accesses).toMatchObject([
      { peripheral_name: name, architectural_block: null },
    ]);
    expect(expected.peripheral_groups).toMatchObject([
      { peripheral_name: name, architectural_block: null },
    ]);
    const required = Buffer.byteLength(JSON.stringify(expected));
    expect(read(required)).toEqual({ ok: true, value: expected });
    expect(read(required - 1)).toMatchObject(
      limitFailure({
        name: "max_representation_bytes",
        maximum: required - 1,
        required,
      }),
    );
  });

  it("charges JSON escaping of a long SVD peripheral name to max_representation_bytes", () => {
    const name = '"'.repeat(60_000);
    const refused = tryScan("arm-thumb", "0x08000000", unalignedThumb, {
      maxRepresentationBytes: 200_000,
      svdProfile: spans(device(blockPeripheral(name, 0x4001_1000, 0x10))),
    });
    expect(refused).toMatchObject(
      limitFailure({
        name: "max_representation_bytes",
        maximum: 200_000,
        required: expect.toSatisfy(
          (required: number) => required > 2 * name.length,
        ),
      }),
    );
  });

  it("counts compact self-targeting A32 literal loads and reports exact required bytes on max_representation_bytes refusal", () => {
    const loads = Buffer.alloc(1024 * 4);
    for (let offset = 0; offset < loads.length; offset += 4)
      loads.writeUInt32LE(0xe51f_0008, offset);
    const options = { maxRepresentationBytes: 4096 };
    expect(tryScan("arm-a32", "0x08000000", loads, options)).toMatchObject(
      limitFailure({
        name: "max_representation_bytes",
        maximum: 4096,
        required: 1024 + 1024 * 420,
      }),
    );
    const mmioOnly = scan("arm-a32", "0x08000000", loads, {
      ...options,
      mmioOnly: true,
    });
    expect(mmioOnly.accesses).toEqual([]);
    expect(mmioOnly.counts.candidate_accesses).toBe(1024);
  });

  it.each([
    {
      name: "after a leading literal pool",
      bytes: [0x00, 0x03, 0x00, 0x60, 0x21, 0xff, 0xff, 0x0d, 0xf0],
      scanOffset: 0,
      instruction: 4,
    },
    {
      name: "over alternate traces inside 3-byte instruction operands",
      bytes: [
        0x00, 0x03, 0x00, 0x60, 0x21, 0xff, 0xff, 0x22, 0x21, 0xff, 0xff, 0x08,
        0xf0, 0x08, 0x00, 0x0d, 0xf0,
      ],
      scanOffset: 4,
      instruction: 4,
    },
    {
      name: "after a return and an unreachable halfword",
      bytes: [
        0x00, 0x03, 0x00, 0x60, 0x0d, 0xf0, 0x00, 0x20, 0x00, 0x21, 0xfd, 0xff,
        0x0d, 0xf0,
      ],
      scanOffset: 4,
      instruction: 9,
    },
  ])("finds an Xtensa L32R $name", ({ bytes, scanOffset, instruction }) => {
    expect(
      scan("xtensa", "0x400d0000", Uint8Array.from(bytes), { scanOffset })
        .accesses,
    ).toMatchObject([
      {
        instruction_offset: instruction,
        instruction_address: `0x400d000${String(instruction)}`,
        mnemonic: "l32r",
        address_register: "a2",
        source: { pool_offset: 0, pool_address: "0x400d0000" },
        address: "0x60000300",
        region_kind: "esp_peripheral",
      },
    ]);
  });

  it("keeps both Xtensa loads after a pool word that looks like an instruction", () => {
    const report = scan(
      "xtensa",
      "0x400d0000",
      Uint8Array.from([
        0x04, 0x40, 0xf4, 0x3f, 0x01, 0xff, 0xff, 0x3f, 0x0d, 0x23, 0x41, 0xfd,
        0xff, 0x51, 0xfd, 0xff,
      ]),
    );
    expect(report.decoder).toMatchObject({
      suppressed_pool_slot_overlaps: 1,
      resolved_pool_loads: 2,
    });
    expect(report.accesses).toHaveLength(2);
  });

  it("preserves Xtensa L32R encoded as 21 36 01 at an address ending in 3", () => {
    const bytes = image(0x3fb70, {}, { 0x44: 0x6000_0300 });
    bytes.set([0x22, 0xc2, 0x00, 0x21, 0x36, 0x01, 0x0d, 0xf0], 0x3fb68);
    for (const scanOffset of [0x3fb68, 0x3fb6b])
      expect(
        scan("xtensa", "0x400d0000", bytes, { scanOffset, maxScanBytes: 32 })
          .accesses,
      ).toMatchObject([
        {
          instruction_offset: 0x3fb6b,
          instruction_address: "0x4010fb6b",
          mnemonic: "l32r",
          address_register: "a2",
          source: { pool_offset: 0x44 },
          address: "0x60000300",
        },
      ]);
  });

  it("finishes an Xtensa image that starts an alternate trace in every slot", () => {
    const slot = Buffer.from([0x00, 0x03, 0x00, 0x60, 0x21, 0xff, 0xff, 0x0d]);
    expect(tryScan("xtensa", "0x400d0000", Buffer.alloc(8192, slot)).ok).toBe(
      true,
    );
  });

  it("reports misaligned base_address and scan_offset as field-specific input issues", () => {
    expect(
      tryScan("arm-thumb", "0x08000001", Buffer.alloc(16), { scanOffset: 1 }),
    ).toMatchObject({
      ok: false,
      error: {
        issues: [{ path: ["base_address"] }, { path: ["scan_offset"] }],
      },
    });
    expect(tryScan("arm-a32", "0x08000002", Buffer.alloc(16))).toMatchObject({
      ok: false,
      error: { issues: [{ path: ["base_address"] }] },
    });
  });
});

describe("loaded constant regions", () => {
  it("checks mapped_image before conventions and does not invent Cortex-M claims for arm-a32", () => {
    expect(
      scan(
        "arm-a32",
        "0x40000000",
        image(
          16,
          {},
          {
            0x00: 0x059f_2000,
            0x04: 0xe59f_3000,
            0x08: 0x4000_0008,
            0x0c: 0xe000_ed00,
          },
        ),
      ).accesses,
    ).toMatchObject([
      {
        source: { disassembly: "ldreq r2, [pc, #0x0]" },
        address: "0x40000008",
        region_kind: "mapped_image",
      },
      {
        address: "0xe000ed00",
        region_kind: "other",
        architectural_block: null,
      },
    ]);
    expect(
      classifyLoadedConstant({
        value: 0xe000_ed04,
        isa: "arm-a32",
        baseAddress: 0x4000_0000,
        fileBytes: 16,
        svdProfile: spans(`<device>
      <name>CustomSoC</name>
      <peripherals>
        <peripheral>
          <name>SYSCTL</name>
          <baseAddress>0xe000ed00</baseAddress>
          <addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock>
        </peripheral>
      </peripherals>
    </device>`),
      }),
    ).toEqual({
      regionKind: "svd_peripheral",
      svdAmbiguous: false,
      architecturalBlock: null,
      svdPeripheral: "SYSCTL",
      svdRegisterOffset: "0x4",
      mmioBaseAddress: 0xe000_ed00,
    });
  });

  it.each([
    [0xe000_ef00, "NVIC"],
    [0xe000_edd0, "SAU"],
    [0xe000_ed90, "MPU"],
    [0xe000_ef34, "FPU"],
    [0xe000_ee00, null],
    [0xe000_ef10, null],
  ])("attributes the Cortex-M SCS address %i to %s", (address, block) => {
    expect(
      classifyThumbConstant(address, EMPTY_SVD_PERIPHERAL_PROFILE)
        .architecturalBlock,
    ).toBe(block);
  });

  it("keeps literal-pool constants that competing equal-width SVD peripherals cover, unnamed with an anomaly", () => {
    const bytes = image(
      12,
      {},
      { 0: 0xe59f_0000, 4: 0xe1a0_0000, 8: 0x1c20_0004 },
    );
    const scanWith = (...names: readonly string[]) =>
      scan("arm-a32", "0x00000000", bytes, {
        mmioOnly: true,
        svdProfile: spans(
          device(
            names.map((name) => blockPeripheral(name, 0x1c20_0000)).join(""),
          ),
        ),
      });
    const named = scanWith("TIMER0");
    expect(named.accesses).toMatchObject([
      { address: "0x1c200004", peripheral_name: "TIMER0" },
    ]);
    expect(named.anomalies).toEqual([]);

    const ambiguous = scanWith("TIMER0", "TIMER1");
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
    const report = scan(
      "arm-thumb",
      "0x08000000",
      image(
        16,
        { 0: 0x4801, 2: 0x4902, 4: 0xbf00, 6: 0xbf00 },
        { 8: 0x4000_0004, 12: 0x4000_0104 },
      ),
      {
        mmioOnly: true,
        svdProfile: spans(
          device(
            blockPeripheral("TIM2", 0x4000_0000) +
              blockPeripheral("TIM3", 0x4000_0000),
          ),
        ),
      },
    );
    expect(report.accesses.map((row) => row.region_kind)).toEqual([
      "svd_peripheral",
      "cortex_m_peripheral",
    ]);
    expect(report.peripheral_groups).toMatchObject([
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

describe("CMSIS-SVD peripheral spans", () => {
  it.each([
    ["0X40020C00", "0X400"],
    ["+0x40020c00", "+1024"],
    ["+1073875968", "+0X400"],
    ["#1000000000000100000110000000000", "#10000000000"],
    ["+0x100083K", "1k"],
  ])(
    "keeps a peripheral with base %s and block size %s and its derived peripheral",
    (base, size) => {
      const profile = spans(`<device><peripherals>
        <peripheral>
          <name>GPIOD</name>
          <baseAddress>${base}</baseAddress>
          <addressBlock><offset>0X0</offset><size>${size}</size><usage>registers</usage></addressBlock>
        </peripheral>
        <peripheral derivedFrom="GPIOD">
          <name>GPIOE</name>
          <baseAddress>0X40021000</baseAddress>
        </peripheral>
      </peripherals></device>`);
      expect(classifyThumbConstant(0x4002_0c14, profile)).toMatchObject({
        svdPeripheral: "GPIOD",
        svdRegisterOffset: "0x14",
      });
      expect(classifyThumbConstant(0x4002_1014, profile)).toMatchObject({
        svdPeripheral: "GPIOE",
        svdRegisterOffset: "0x14",
      });
    },
  );

  it.each(["0x100000000", "4g", `#1${"0".repeat(32)}`, "#102", "1q"])(
    "skips a peripheral whose base address is %s",
    (base) => {
      const profile = spans(
        device(
          `<peripheral><name>BAD</name><baseAddress>${base}</baseAddress><addressBlock><offset>0</offset><size>0x10</size><usage>registers</usage></addressBlock></peripheral>`,
        ),
      );
      expect(profile.peripheralCount).toBe(0);
      expect(profile.segments).toEqual([]);
    },
  );

  it("resolves multi-hop derivedFrom chains, leaves unknown extents unmatched, and preserves disjoint addressBlock gaps", () => {
    const profile = spans(`<device>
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
    </device>`);
    expect(classifyThumbConstant(0x4000_4800, profile)).toMatchObject({
      svdPeripheral: "TIM_LEAF",
      svdRegisterOffset: "0x800",
    });
    expect(peripheralAt(0x4000_8010, profile)).toBeNull();
    expect(classifyThumbConstant(0x5000_0804, profile)).toMatchObject({
      svdPeripheral: "GAP_B",
      svdRegisterOffset: "0x4",
    });
    expect(peripheralAt(0x5000_0400, profile)).toBeNull();
    expect(classifyThumbConstant(0x5000_1020, profile)).toMatchObject({
      svdPeripheral: "SPARSE_A",
      svdRegisterOffset: "0x1020",
    });
  });

  it("preserves gapped register arrays and leaves tied peripherals unnamed", () => {
    const profile = spans(`<device>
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
    </device>`);
    expect(peripheralAt(0x4002_0000, profile)).toBe("GAPPED_PERIPH");
    expect(peripheralAt(0x4002_1000, profile)).toBe("GAPPED_PERIPH");
    expect(peripheralAt(0x4002_0800, profile)).toBeNull();
    expect(peripheralAt(0x4003_0000, profile)).toBeNull();
  });

  it("expands repeated acyclic cluster templates at independent sibling and array offsets", () => {
    const profile = spans(`<device><peripherals><peripheral>
      <name>PORTS</name><baseAddress>0x40000000</baseAddress>
      <registers>
        <cluster><name>BASE</name><addressOffset>0</addressOffset>
          <cluster><name>INNER</name><addressOffset>8</addressOffset>
            <register><name>CFG</name><addressOffset>4</addressOffset><size>32</size></register>
          </cluster>
        </cluster>
        <cluster derivedFrom="BASE"><name>PORT%s</name><addressOffset>0x20</addressOffset>
          <dim>2</dim><dimIncrement>0x10</dimIncrement>
        </cluster>
        <cluster derivedFrom="BASE"><name>COPY</name><addressOffset>0x80</addressOffset></cluster>
      </registers>
    </peripheral></peripherals></device>`);
    for (const offset of [0x0c, 0x2c, 0x3c, 0x8c])
      expect(
        classifyThumbConstant(0x4000_0000 + offset, profile),
      ).toMatchObject({
        svdPeripheral: "PORTS",
        svdRegisterOffset: `0x${offset.toString(16)}`,
      });
  });

  it("walks nested and arrayed register clusters", () => {
    const svdProfile = spans(`<device>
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
    </device>`);
    const classify = (value: number) =>
      classifyLoadedConstant({
        value,
        isa: "arm-a32",
        baseAddress: 0,
        fileBytes: 64,
        svdProfile,
      });
    for (const offset of [0x104, 0x10c, 0x124, 0x12c])
      expect(classify(0x1c20_0000 + offset)).toMatchObject({
        regionKind: "svd_peripheral",
        svdPeripheral: "DMA_CTRL",
        svdRegisterOffset: `0x${offset.toString(16)}`,
      });
    expect(classify(0x1c20_0106).svdPeripheral).toBeNull();
  });

  it("rejects duplicate peripheral names", () => {
    expect(
      parseSvdPeripheralSpans(`<device><peripherals>
      <peripheral><name>DUP_P</name><baseAddress>0x40000000</baseAddress><addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral>
      <peripheral><name>DUP_P</name><baseAddress>0x40000004</baseAddress><addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral>
    </peripherals></device>`),
    ).toMatchObject({
      ok: false,
      error: { failure: { kind: "malformed" } },
    });
  });

  it("inherits register sizes that a derived peripheral does not restate", () => {
    const profile = spans(`<device><peripherals>
      <peripheral><name>BASE</name><baseAddress>0x40010000</baseAddress><size>32</size><registers>
        <register><name>R0</name><addressOffset>0x0</addressOffset></register>
        <register><name>R1</name><addressOffset>0x4</addressOffset></register>
      </registers></peripheral>
      <peripheral derivedFrom="BASE"><name>CHILD</name><baseAddress>0x40020000</baseAddress><registers>
        <register><name>R0</name><addressOffset>0x100</addressOffset></register>
      </registers></peripheral>
    </peripherals></device>`);
    expect(classifyThumbConstant(0x4002_0100, profile)).toMatchObject({
      svdPeripheral: "CHILD",
      svdRegisterOffset: "0x100",
    });
    expect(classifyThumbConstant(0x4002_0004, profile)).toMatchObject({
      svdPeripheral: "CHILD",
      svdRegisterOffset: "0x4",
    });
    expect(peripheralAt(0x4002_0000, profile)).toBeNull();
  });

  it("inherits a register's size and a peripheral's address block, and drops a register with a missing template", () => {
    const profile = spans(`<device>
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
    </device>`);
    expect(classifyThumbConstant(0x4004_0020, profile)).toMatchObject({
      svdPeripheral: "NARROW_REGS",
      svdRegisterOffset: "0x20",
    });
    for (const address of [0x4004_0021, 0x4004_0023, 0x4004_0030])
      expect(peripheralAt(address, profile)).toBeNull();
    expect(classifyThumbConstant(0x4006_0040, profile)).toMatchObject({
      svdPeripheral: "BLOCK_CHILD",
      svdRegisterOffset: "0x40",
    });
  });

  it("expands peripheral arrays and resolves derivedFrom and qualified register references by the array name", () => {
    const profile = spans(`<device><peripherals>
      <peripheral>
        <dim>2</dim><dimIncrement>0x400</dimIncrement>
        <name>SPI[%s]</name><baseAddress>0x40013000</baseAddress>
        <addressBlock><offset>0x0</offset><size>0x100</size></addressBlock>
      </peripheral>
      <peripheral derivedFrom="SPI[%s]">
        <name>I2S</name><baseAddress>0x40020000</baseAddress>
      </peripheral>
    </peripherals></device>`);
    expect(profile.peripheralCount).toBe(3);
    expect(classifyThumbConstant(0x4001_3404, profile)).toMatchObject({
      svdPeripheral: "SPI[1]",
      svdRegisterOffset: "0x4",
    });
    expect(classifyThumbConstant(0x4002_0010, profile)).toMatchObject({
      svdPeripheral: "I2S",
      svdRegisterOffset: "0x10",
    });
    expect(
      classifyThumbConstant(
        0x4001_0020,
        spans(`<device><peripherals>
      <peripheral>
        <dim>2</dim><dimIncrement>0x1000</dimIncrement>
        <name>P[%s]</name><baseAddress>0x40000000</baseAddress>
        <registers><register><name>R</name><addressOffset>0x10</addressOffset><size>32</size></register></registers>
      </peripheral>
      <peripheral>
        <name>Q</name><baseAddress>0x40010000</baseAddress>
        <registers><register derivedFrom="P[%s].R"><name>RQ</name><addressOffset>0x20</addressOffset></register></registers>
      </peripheral>
    </peripherals></device>`),
      ),
    ).toMatchObject({ svdPeripheral: "Q", svdRegisterOffset: "0x20" });
  });

  it("merges a contiguous register array into one interval within a small node limit", () => {
    expect(
      spans(
        `<device><peripherals><peripheral><name>COMPACT_ARR</name><baseAddress>0x40030000</baseAddress><size>32</size><registers><register><name>BUF%s</name><addressOffset>0x0</addressOffset><dim>1024</dim><dimIncrement>4</dimIncrement></register></registers></peripheral></peripherals></device>`,
        64,
      ).intervals,
    ).toHaveLength(1);
  });

  const svdRegister = `<register><name>R0</name><addressOffset>0x0</addressOffset><size>32</size></register>`;
  const svdCluster = (name: string, body: string, derivedFrom?: string) =>
    `<cluster${derivedFrom === undefined ? "" : ` derivedFrom="${derivedFrom}"`}><name>${name}</name><addressOffset>0x10</addressOffset>${body}</cluster>`;
  const svdSelfReferences = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      svdCluster(`C${String(index)}`, "", "A"),
    ).join("");

  it.each([
    [
      "its parent",
      svdCluster("A", svdRegister + svdCluster("C", "", "A")),
      [0x10],
      [0x20],
    ],
    [
      "its grandparent",
      svdCluster(
        "A",
        svdRegister + svdCluster("B", svdRegister + svdCluster("C", "", "A")),
      ),
      [0x10, 0x20],
      [0x30],
    ],
    [
      "each other's parent",
      svdCluster(
        "A",
        svdRegister + svdCluster("M", svdRegister + svdCluster("X", "", "B")),
      ) +
        svdCluster(
          "B",
          svdRegister + svdCluster("N", svdRegister + svdCluster("Y", "", "A")),
        ),
      [0x10, 0x20, 0x30],
      [0x50],
    ],
    [
      "a shared parent twelve times",
      svdCluster("A", svdRegister + svdSelfReferences(12)),
      [0x10],
      [0x20],
    ],
  ] as const)(
    "drops a cyclic cluster that derives from %s",
    (_name, registers, present, absent) => {
      const steps = parseSvdPeripheralSpansSteps(
        `<device><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers>${registers}</registers></peripheral></peripherals></device>`,
      );
      let pulled = 0;
      let next = steps.next();
      while (!next.done && pulled < 200) {
        pulled += 1;
        next = steps.next();
      }
      if (!next.done || !next.value.ok)
        throw new Error("the SVD expansion did not finish");
      const profile = next.value.value;
      for (const offset of present)
        expect(findSvdMatch(0x4000_0000 + offset, profile)).toBeDefined();
      for (const offset of absent)
        expect(findSvdMatch(0x4000_0000 + offset, profile)).toBeUndefined();
    },
  );
});

describe("CMSIS-SVD expansion limits", () => {
  const chain = (
    length: number,
    peripheral: (index: number) => {
      readonly derivedFrom: number | undefined;
      readonly body: string;
      readonly base: number;
    },
  ): string =>
    device(
      Array.from({ length }, (_, index) => {
        const { derivedFrom, body, base } = peripheral(index);
        const derived =
          derivedFrom === undefined
            ? ""
            : ` derivedFrom="P_${String(derivedFrom)}"`;
        return `<peripheral${derived}><name>P_${String(index)}</name><baseAddress>0x${base.toString(16)}</baseAddress>${body}</peripheral>`;
      }).join(""),
    );
  const registers = (name: string, offset: number): string =>
    `<size>32</size><registers><register><name>${name}</name><addressOffset>0x${offset.toString(16)}</addressOffset></register></registers>`;

  it("counts the blocks that derived peripherals copy", () => {
    const blocks = Array.from(
      { length: 32 },
      (_, index) =>
        `<addressBlock><offset>0x${(index * 16).toString(16)}</offset><size>0x4</size><usage>registers</usage></addressBlock>`,
    ).join("");
    expect(
      parseSvdPeripheralSpans(
        chain(33, (index) => ({
          derivedFrom: index === 0 ? undefined : 0,
          body: index === 0 ? blocks : "",
          base: 0x4000_0000 + index * 0x1000,
        })),
        500,
      ),
    ).toMatchObject(
      limitFailure({
        name: "max_svd_xml_nodes",
        maximum: 500,
        required: 33 * 32,
      }),
    );
  });

  it("resolves a 15,000-step derivedFrom chain declared from the leaf up", () => {
    const depth = 15_000;
    const profile = spans(
      device(
        Array.from({ length: depth }, (_, step) => {
          const index = depth - step;
          return `<peripheral derivedFrom="P_${String(index - 1)}"><name>P_${String(index)}</name><baseAddress>0x${(0x4000_0000 + index * 0x10).toString(16)}</baseAddress></peripheral>`;
        }).join("") + blockPeripheral("P_0", 0x4000_0000, 4),
      ),
      200_000,
    );
    expect(peripheralAt(0x4000_0000 + depth * 0x10, profile)).toBe(
      `P_${String(depth)}`,
    );
  });

  it("counts arrayed clusters across peripherals", () => {
    const clusters = Array.from(
      { length: 4 },
      (_, index) =>
        `<peripheral><name>CL_${String(index)}</name><baseAddress>0x${(0x4000_0000 + index * 0x10000).toString(16)}</baseAddress><registers><cluster><name>C%s</name><addressOffset>0x0</addressOffset><dim>200</dim><dimIncrement>0x8</dimIncrement><register><name>R0</name><addressOffset>0x0</addressOffset><size>32</size></register></cluster></registers></peripheral>`,
    ).join("");
    expect(parseSvdPeripheralSpans(device(clusters), 500)).toMatchObject(
      limitFailure({ name: "max_svd_xml_nodes", maximum: 500 }),
    );
  });

  it("reports the full size of a chain that accumulates registers", () => {
    const refused = parseSvdPeripheralSpans(
      chain(4_000, (index) => ({
        derivedFrom: index < 3_999 ? index + 1 : undefined,
        body: registers(`R_${String(index)}`, index * 4),
        base: 0x5000_0000 + index * 0x1000,
      })),
      200_000,
    );
    expect(refused).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "limit",
          format: "cmsis-svd",
          detail: expect.stringMatching(/\b1000405\b/u),
          limit: { name: "max_svd_xml_nodes", maximum: 200_000 },
        },
      },
    });
    if (!refused.ok)
      expect(refused.error.failure).not.toHaveProperty("limit.required");
  });

  it("limits a chain whose register names arrive in sorted order and accepts it with room", () => {
    const xml = chain(300, (index) => ({
      derivedFrom: index < 299 ? index + 1 : undefined,
      body: registers(`A${String(index).padStart(4, "0")}`, index * 4),
      base: 0x7000_0000 + index * 0x1000,
    }));
    expect(parseSvdPeripheralSpans(xml, 2_500)).toMatchObject(
      limitFailure({ name: "max_svd_xml_nodes" }),
    );
    expect(spans(xml, 60_000).peripheralCount).toBe(300);
  });

  it("bounds the names and instances of a peripheral array", () => {
    expect(
      parseSvdPeripheralSpans(
        device(
          `<peripheral><dim>4</dim><dimIncrement>0x100</dimIncrement><name>${"N".repeat(40)}[%s]</name><baseAddress>0x40000000</baseAddress></peripheral>`,
        ),
        200_000,
        100,
      ),
    ).toMatchObject(
      limitFailure({ name: "max_svd_expanded_chars", maximum: 100 }),
    );
    expect(
      parseSvdPeripheralSpans(
        device(
          `<peripheral><dim>4294967295</dim><dimIncrement>4</dimIncrement><name>P[%s]</name><baseAddress>0</baseAddress></peripheral>`,
        ),
        1_000,
      ),
    ).toMatchObject(
      limitFailure({ name: "max_svd_xml_nodes", maximum: 1_000 }),
    );
  });

  it("sweeps 5,000 overlapping equal spans linearly", () => {
    const xml = device(
      Array.from({ length: 5_000 }, (_, index) =>
        blockPeripheral(
          `OV_${String(index)}`,
          0x4000_0000 + index * 4,
          0x10_0000,
        ),
      ).join(""),
    );
    const started = performance.now();
    const profile = spans(xml, 200_000);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(peripheralAt(0x4000_0000, profile)).toBe("OV_0");
    expect(peripheralAt(0x4000_0008, profile)).toBeNull();
  });

  it("does not walk empty clusters once per array element", () => {
    const xml = device(
      `<peripheral><name>EMPTY_CL</name><baseAddress>0x40000000</baseAddress><registers><cluster><name>OUTER%s</name><addressOffset>0x0</addressOffset><dim>90000</dim><dimIncrement>0x4</dimIncrement>${"<cluster/>".repeat(10_000)}</cluster></registers></peripheral>`,
    );
    const started = performance.now();
    expect(parseSvdPeripheralSpans(xml, 200_000).ok).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("resolves a 12,000-step chain that overrides one register at each step", () => {
    const xml = chain(12_000, (index) => ({
      derivedFrom: index > 0 ? index - 1 : undefined,
      body: registers("R", 4),
      base: 0x6000_0000 + index * 0x10,
    }));
    const started = performance.now();
    expect(spans(xml, 200_000).intervals).toHaveLength(12_000);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
