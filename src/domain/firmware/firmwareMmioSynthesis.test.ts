import { describe, expect, it } from "vitest";

import { expectResultValue } from "../../../tests/support/expectResultValue.js";
import {
  firmwareMmioReportSchema,
  mmioAccessCountsMatch,
} from "./firmwareMmio.js";
import {
  parseFirmwareMmioSynthesis,
  type ParseFirmwareMmioSynthesisOptions,
} from "./firmwareMmioSynthesisParser.js";
import {
  matchSvdAddress,
  parseSvdPeripheralMap,
} from "./firmwareSvdPeripherals.js";

const encodeRiscvU = (opcode: number, rd: number, imm20: number): number =>
  (((imm20 & 0xfffff) << 12) | ((rd & 0x1f) << 7) | (opcode & 0x7f)) >>> 0;

const encodeRiscvI = (
  opcode: number,
  rd: number,
  funct3: number,
  rs1: number,
  imm12: number,
): number =>
  (((imm12 & 0xfff) << 20) |
    ((rs1 & 0x1f) << 15) |
    ((funct3 & 0x7) << 12) |
    ((rd & 0x1f) << 7) |
    (opcode & 0x7f)) >>>
  0;

const encodeRiscvS = (
  funct3: number,
  rs1: number,
  rs2: number,
  imm12: number,
): number => {
  const u = imm12 & 0xfff;
  return (
    (((u >>> 5) << 25) |
      ((rs2 & 0x1f) << 20) |
      ((rs1 & 0x1f) << 15) |
      ((funct3 & 0x7) << 12) |
      ((u & 0x1f) << 7) |
      0x23) >>>
    0
  );
};

const bytesOf =
  (write: "writeUInt32LE" | "writeUInt32BE") =>
  (...words: readonly number[]): Buffer => {
    const bytes = Buffer.alloc(words.length * 4);
    words.forEach((word, index) => bytes[write](word, index * 4));
    return bytes;
  };
const littleEndian = bytesOf("writeUInt32LE");
const bigEndian = bytesOf("writeUInt32BE");

const halfWord = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
};

const parse = (
  architecture: ParseFirmwareMmioSynthesisOptions["architecture"],
  scanBytes: Buffer,
  options: Partial<ParseFirmwareMmioSynthesisOptions> = {},
) =>
  parseFirmwareMmioSynthesis({
    artifact: {
      path: "/fw/image.bin",
      sha256: "a".repeat(64),
      bytes: scanBytes.length,
    },
    architecture,
    baseAddressHex: "0x00000000",
    scanOffset: 0,
    maxScanBytes: scanBytes.length,
    maxWindowInstructions: 16,
    mmioOnly: true,
    scanBytes,
    svdSupplied: options.svdPeripherals !== undefined,
    svdPeripherals: [],
    svdSkipped: [],
    ...options,
  });

const report = (...input: Parameters<typeof parse>) =>
  expectResultValue(parse(...input));

const addresses = (...input: Parameters<typeof parse>): string[] =>
  report(...input).accesses.map(({ address }) => address);

const svdMap = (...input: Parameters<typeof parseSvdPeripheralMap>) =>
  expectResultValue(parseSvdPeripheralMap(...input));

const LIMIT = { ok: false, error: { failure: { kind: "limit" } } };

describe("parseFirmwareMmioSynthesis across hardware ISAs", () => {
  it("disassembles RISC-V RV32IMC LUI + LW/SW/ADDI mixed with 16-bit RVC instructions and binds CMSIS-SVD registers", () => {
    const svd = svdMap(`
      <device>
        <peripherals>
          <peripheral>
            <name>USART1</name>
            <baseAddress>0x40013800</baseAddress>
            <addressBlock><offset>0</offset><size>0x400</size></addressBlock>
            <registers>
              <register><name>STATR</name><addressOffset>0x00</addressOffset><size>32</size></register>
              <register><name>DATAR</name><addressOffset>0x04</addressOffset><size>32</size></register>
            </registers>
          </peripheral>
          <peripheral derivedFrom="USART1">
            <name>USART2</name>
            <baseAddress>0x40004400</baseAddress>
          </peripheral>
        </peripherals>
      </device>
    `);
    const parsed = report(
      "riscv32",
      Buffer.concat([
        littleEndian(encodeRiscvU(0x37, 15, 0x40014)),
        halfWord(0x0001),
        littleEndian(
          encodeRiscvI(0x03, 14, 2, 15, -0x800),
          encodeRiscvS(2, 15, 14, -0x7fc),
          encodeRiscvU(0x37, 10, 0x40004),
          encodeRiscvI(0x13, 10, 0, 10, 0x404),
        ),
      ]),
      { svdPeripherals: svd.peripherals, svdSkipped: svd.skipped },
    );
    expect(firmwareMmioReportSchema.safeParse(parsed).success).toBe(true);
    expect(mmioAccessCountsMatch(parsed)).toBe(true);
    expect(parsed.decoder).toMatchObject({ decoded_instructions: 6 });
    expect(parsed.counts).toMatchObject({
      loads: 1,
      stores: 1,
      address_materializations: 1,
    });
    expect(parsed.accesses).toMatchObject([
      {
        source: { pattern: "lui+lw" },
        access_kind: "load",
        access_width_bytes: 4,
        address: "0x40013800",
        peripheral_name: "USART1",
        register_name: "STATR",
      },
      {
        source: { pattern: "lui+sw" },
        access_kind: "store",
        address: "0x40013804",
        peripheral_name: "USART1",
        register_name: "DATAR",
      },
      {
        source: { pattern: "lui+addi" },
        access_kind: "address_materialization",
        address: "0x40004404",
        peripheral_name: "USART2",
        register_name: "DATAR",
      },
    ]);
    expect(parsed.svd_profile).toEqual({
      supplied: true,
      peripheral_count: 2,
      matched_access_count: 3,
      exact_register_match_count: 3,
    });
  });

  it("uses a MIPS32 KSEG1 base in the branch delay slot, clears it after, and matches the SVD by physical address", () => {
    const { peripherals: svdPeripherals } = svdMap(`
      <device>
        <peripherals>
          <peripheral>
            <name>UART0</name>
            <baseAddress>0x18020000</baseAddress>
            <registers>
              <register><name>THR</name><addressOffset>0x00</addressOffset><size>32</size></register>
            </registers>
          </peripheral>
        </peripherals>
      </device>
    `);
    const lui = 0x3c08_b802;
    const jumpReturn = 0x03e0_0008;
    const storeInDelaySlot = 0xad04_0000;
    const loadAfterDelaySlot = 0x8d02_0004;
    expect(
      report(
        "mips32be",
        bigEndian(lui, jumpReturn, storeInDelaySlot, loadAfterDelaySlot),
        { baseAddressHex: "0xbfc00000", svdPeripherals },
      ).accesses,
    ).toMatchObject([
      {
        source: { pattern: "lui+sw" },
        access_kind: "store",
        address: "0xb8020000",
        physical_address: "0x18020000",
        region_kind: "svd_peripheral",
        peripheral_name: "UART0",
        register_name: "THR",
      },
    ]);
  });

  it("disassembles PowerPC Book-E LIS+ORI+STW and ARM64 ADRP+LDR/STR peripheral accesses", () => {
    expect(
      report("ppc32be", bigEndian(0x3c60_c3f9, 0x6063_4000, 0x9083_0010))
        .accesses,
    ).toMatchObject([
      {
        source: { pattern: "lis+ori" },
        access_kind: "address_materialization",
        address: "0xc3f94000",
      },
      {
        source: { pattern: "lis+ori+stw" },
        access_kind: "store",
        address: "0xc3f94010",
      },
    ]);
    expect(
      report("arm64", littleEndian(0x9004_8000, 0xb940_1801)).accesses,
    ).toMatchObject([
      {
        source: { pattern: "adrp+ldr" },
        access_kind: "load",
        access_width_bytes: 4,
        address: "0x9000018",
        region_kind: "architectural_mmio",
      },
    ]);
  });

  it("does not classify arm64 SRAM globals above 0xf0000000 as MMIO when the image runs from that window", () => {
    const sram = littleEndian(0x9000_0088, 0xb941_3109);
    const baseAddressHex = "0xff100000";
    const unfiltered = report("arm64", sram, {
      baseAddressHex,
      mmioOnly: false,
    });
    expect(unfiltered.counts.mmio_accesses).toBe(0);
    expect(unfiltered.accesses).toMatchObject([
      { address: "0xff110130", region_kind: "other" },
    ]);
    expect(
      report("arm64", littleEndian(0x907f_0000, 0xb940_0001)).accesses,
    ).toMatchObject([
      { address: "0xfe000000", region_kind: "architectural_mmio" },
    ]);
    const { peripherals: svdPeripherals } = svdMap(`
      <device>
        <peripherals>
          <peripheral>
            <name>UART9</name>
            <baseAddress>0xff110000</baseAddress>
            <addressBlock><offset>0</offset><size>0x1000</size></addressBlock>
            <registers>
              <register><name>DR</name><addressOffset>0x130</addressOffset><size>32</size></register>
            </registers>
          </peripheral>
        </peripherals>
      </device>
    `);
    expect(
      report("arm64", sram, { baseAddressHex, svdPeripherals }).accesses,
    ).toMatchObject([
      {
        address: "0xff110130",
        region_kind: "svd_peripheral",
        peripheral_name: "UART9",
        register_name: "DR",
      },
    ]);
  });

  it("does not treat ESP32-C3 mapped flash as MMIO", () => {
    expect(
      addresses(
        "riscv32",
        littleEndian(
          encodeRiscvU(0x37, 10, 0x42000),
          encodeRiscvI(0x03, 11, 2, 10, 0),
          encodeRiscvU(0x37, 12, 0x60000),
          encodeRiscvI(0x03, 13, 2, 12, 0),
        ),
        { baseAddressHex: "0x40380000" },
      ),
    ).toEqual(["0x60000000"]);
  });

  it("names max_scan_bytes when it cuts an instruction in half", () => {
    const { limitations } = report(
      "mips32be",
      bigEndian(0x3c08_b802, 0xad04_0000),
      { baseAddressHex: "0xbfc00000", maxScanBytes: 6 },
    );
    expect(limitations).toContainEqual(
      expect.stringContaining("max_scan_bytes (6)"),
    );
    expect(limitations).not.toContainEqual(
      expect.stringContaining("do not form a complete instruction"),
    );
  });
});

describe("tracked register state", () => {
  it("expires a producer by its age through an ADDI chain", () => {
    const addi = encodeRiscvI(0x13, 10, 0, 10, 4);
    expect(
      addresses(
        "riscv32",
        littleEndian(encodeRiscvU(0x37, 10, 0x40004), addi, addi, addi),
        { maxWindowInstructions: 2 },
      ),
    ).toEqual(["0x40004004", "0x40004008"]);
  });

  it("forgets a RISC-V base overwritten by a compressed shift", () => {
    expect(
      addresses(
        "riscv32",
        Buffer.concat([
          littleEndian(encodeRiscvU(0x37, 10, 0x40004)),
          halfWord(0x0506),
          littleEndian(encodeRiscvS(2, 10, 11, 0)),
        ]),
      ),
    ).toEqual([]);
  });

  it.each([
    {
      name: "PowerPC r0 as a source, the LWZU base update, and an XORI overwrite",
      architecture: "ppc32be",
      bytes: bigEndian(
        ...Object.values({
          "lis r0, 0xc3f9": 0x3c00_c3f9,
          "ori r3, r0, 0x4000": 0x6003_4000,
          "lwzu r4, 4(r3)": 0x8483_0004,
          "lwz r5, 4(r3)": 0x80a3_0004,
          "xori r3, r4, 1": 0x6883_0001,
          "lwz r6, 0(r3)": 0x80c3_0000,
        }),
      ),
      expected: ["0xc3f94000", "0xc3f94004", "0xc3f94008"],
    },
    {
      name: "a PowerPC ADD that reads the base",
      architecture: "ppc32be",
      bytes: bigEndian(0x3c60_c3f9, 0x7c83_2a14, 0x90c3_0000),
      expected: ["0xc3f90000"],
    },
    {
      name: "ARM64 ADD #0, an LDP that overwrites the base, and a TBZ branch",
      architecture: "arm64",
      bytes: littleEndian(
        ...Object.values({
          "adrp x0, 0x9000000": 0x9004_8000,
          "add x0, x0, #0": 0x9100_0000,
          "ldr w1, [x0]": 0xb940_0001,
          "ldp x2, x0, [sp]": 0xa940_03e2,
          "ldr w3, [x0, #4]": 0xb940_0403,
          "adrp x4, 0x9000000": 0x9004_8004,
          "tbz w5, #0, +8": 0x3600_0045,
          "ldr w6, [x4, #8]": 0xb940_0886,
        }),
      ),
      expected: ["0x9000000"],
    },
    {
      name: "an ARM64 literal load that keeps the base and a CASA that overwrites it",
      architecture: "arm64",
      bytes: littleEndian(
        0x9004_8000,
        0x5800_0002,
        0xb940_0001,
        0xc8e0_7c41,
        0xb940_0403,
        0,
      ),
      expected: ["0x9000000"],
    },
    {
      name: "a MIPS branch-likely delay slot",
      architecture: "mips32le",
      baseAddressHex: "0x80000000",
      bytes: littleEndian(0x3c08_b802, 0x5120_0002, 0xad0a_0000, 0xad0a_0004),
      expected: ["0xb8020000"],
    },
    {
      name: "a MIPS EXT that reads another register",
      architecture: "mips32le",
      baseAddressHex: "0x80000000",
      bytes: littleEndian(0x3c08_b802, 0x7d49_4000, 0xad0b_0000),
      expected: ["0xb8020000"],
    },
  ] as const)(
    "tracks $name",
    ({ architecture, bytes, expected, ...options }) => {
      expect(addresses(architecture, bytes, options)).toEqual(expected);
    },
  );
});

describe("CMSIS-SVD peripherals", () => {
  it("resolves chained derivedFrom, shares registers, and preserves addressBlock gaps", () => {
    const { peripherals } = svdMap(`
      <device>
        <peripherals>
          <peripheral>
            <name>TIM_BASE</name>
            <baseAddress>0x30000000</baseAddress>
            <addressBlock><offset>0x100</offset><size>0x100</size></addressBlock>
            <registers>
              <register><name>CR1</name><addressOffset>0x100</addressOffset><size>32</size></register>
            </registers>
          </peripheral>
          <peripheral derivedFrom="TIM_BASE">
            <name>TIM_MID</name>
            <baseAddress>0x30001000</baseAddress>
          </peripheral>
          <peripheral derivedFrom="TIM_MID">
            <name>TIM_LEAF</name>
            <baseAddress>0x30002000</baseAddress>
          </peripheral>
        </peripherals>
      </device>
    `);
    expect(peripherals[1]!.registers).toBe(peripherals[0]!.registers);
    expect(peripherals[2]!.registers).toBe(peripherals[0]!.registers);
    expect(
      report(
        "riscv32",
        littleEndian(
          encodeRiscvU(0x37, 10, 0x30002),
          encodeRiscvI(0x03, 11, 2, 10, 0x20),
          encodeRiscvI(0x03, 12, 2, 10, 0x100),
        ),
        { svdPeripherals: peripherals },
      ).accesses,
    ).toMatchObject([
      {
        address: "0x30002100",
        peripheral_name: "TIM_LEAF",
        register_name: "CR1",
      },
    ]);
  });

  it("rejects a derivedFrom cycle", () => {
    expect(
      parseSvdPeripheralMap(`
      <device><peripherals>
        <peripheral derivedFrom="B"><name>A</name><baseAddress>0x40000000</baseAddress></peripheral>
        <peripheral derivedFrom="A"><name>B</name><baseAddress>0x40001000</baseAddress></peripheral>
      </peripherals></device>
    `).ok,
    ).toBe(false);
  });

  it("charges a derived peripheral that overrides registers", () => {
    expect(
      parseSvdPeripheralMap(
        `
      <device><peripherals>
        <peripheral>
          <name>P0</name><baseAddress>0x40000000</baseAddress>
          <registers>
            <register><name>REG_ALPHA</name><addressOffset>0</addressOffset></register>
            <register><name>REG_BETA</name><addressOffset>4</addressOffset></register>
          </registers>
        </peripheral>
        <peripheral derivedFrom="P0">
          <name>P1</name><baseAddress>0x40001000</baseAddress>
          <registers>
            <register><name>REG_LOCAL</name><addressOffset>8</addressOffset></register>
          </registers>
        </peripheral>
      </peripherals></device>
    `,
        { maxExpandedChars: 42 },
      ),
    ).toMatchObject(LIMIT);
  });

  it("charges a deep derivedFrom chain of address blocks", () => {
    const chain = Array.from({ length: 1500 }, (_, index) => {
      const last = index === 1499;
      const derived = last ? "" : ` derivedFrom="N${String(index + 1)}"`;
      const blocks = last
        ? "<addressBlock><offset>0</offset><size>0x10</size></addressBlock><addressBlock><offset>0x100</offset><size>0x10</size></addressBlock>"
        : "";
      return `<peripheral${derived}><name>N${String(index)}</name><baseAddress>0x${(0x4000_0000 + index * 0x1000).toString(16)}</baseAddress>${blocks}</peripheral>`;
    }).join("");
    const xml = `<device><peripherals>${chain}</peripherals></device>`;
    expect(parseSvdPeripheralMap(xml).ok).toBe(true);
    expect(
      parseSvdPeripheralMap(xml, { maxExpandedChars: 16_384 }),
    ).toMatchObject(LIMIT);
  });

  it("expands register arrays in every peripheral instance and keeps invalid arrays as skipped", () => {
    const svd = svdMap(`
      <device><peripherals>
        <peripheral>
          <dim>2</dim><dimIncrement>0x10000</dimIncrement>
          <name>DMA%s</name><baseAddress>0x40000000</baseAddress>
          <registers>
            <register>
              <dim>3</dim><dimIncrement>0x800</dimIncrement><dimIndex>A,B,C</dimIndex>
              <name>CH%s_CFG</name><addressOffset>0x10</addressOffset><size>32</size>
            </register>
            <register><name>STATUS</name><addressOffset>0x4</addressOffset></register>
            <register>
              <dim>2</dim>
              <name>BAD[%s]</name><addressOffset>0x20</addressOffset>
            </register>
          </registers>
        </peripheral>
        <peripheral derivedFrom="DMA0"><name>DMA9</name><baseAddress>0x40090000</baseAddress></peripheral>
      </peripherals></device>
    `);
    const registerAt = (address: bigint) => {
      const match = matchSvdAddress(svd.peripherals, address);
      return match && `${match.peripheralName}.${match.registerName}`;
    };
    expect(
      [
        0x4000_0004n,
        0x4000_0010n,
        0x4000_0810n,
        0x4000_1010n,
        0x4001_0810n,
        0x4009_1010n,
        0x4000_0020n,
      ].map(registerAt),
    ).toEqual([
      "DMA0.STATUS",
      "DMA0.CHA_CFG",
      "DMA0.CHB_CFG",
      "DMA0.CHC_CFG",
      "DMA1.CHB_CFG",
      "DMA9.CHC_CFG",
      "DMA0.null",
    ]);
    expect(svd.skipped).toEqual([
      "Skipped CMSIS-SVD <register> array BAD[%s] in DMA%s without a valid positive <dim> and <dimIncrement>.",
    ]);
  });

  it("charges each register array instance and stops arrays at the end of the address space", () => {
    const arrayOf = (dim: string, offset: string) =>
      `<device><peripherals><peripheral><name>P</name><baseAddress>0</baseAddress><registers><register><dim>${dim}</dim><dimIncrement>4</dimIncrement><name>R[%s]</name><addressOffset>${offset}</addressOffset></register></registers></peripheral></peripherals></device>`;
    expect(parseSvdPeripheralMap(arrayOf("4294967295", "0"))).toMatchObject({
      ok: false,
      error: {
        failure: { kind: "limit", limit: { name: "max_svd_expanded_chars" } },
      },
    });
    const edge = parseSvdPeripheralMap(arrayOf("4", "0xfffffffffffffff8"));
    expect(edge.ok).toBe(true);
    if (!edge.ok) return;
    expect([...edge.value.peripherals[0]!.registers]).toEqual([
      [0xffff_ffff_ffff_fff8n, { name: "R[0]", sizeBits: null }],
      [0xffff_ffff_ffff_fffcn, { name: "R[1]", sizeBits: null }],
    ]);
  });

  it("expands peripheral arrays, resolves derivedFrom by the array name, skips invalid arrays, and charges each instance", () => {
    const svd = svdMap(`
      <device><peripherals>
        <peripheral>
          <dim>2</dim><dimIncrement>0x1000</dimIncrement>
          <name>CAN[%s]</name><baseAddress>0x40006000</baseAddress>
          <registers><register><name>MCR</name><addressOffset>0x0</addressOffset></register></registers>
        </peripheral>
        <peripheral derivedFrom="CAN[%s]">
          <name>CANFD</name><baseAddress>0x40009000</baseAddress>
        </peripheral>
        <peripheral>
          <dim>2</dim>
          <name>BAD[%s]</name><baseAddress>0x50000000</baseAddress>
        </peripheral>
      </peripherals></device>
    `);
    expect(svd.peripherals.map(({ name }) => name)).toEqual([
      "CAN[0]",
      "CAN[1]",
      "CANFD",
    ]);
    expect(svd.skipped).toEqual([
      "Skipped CMSIS-SVD <peripheral> array BAD[%s] without a valid positive <dim> and <dimIncrement>.",
    ]);
    expect(matchSvdAddress(svd.peripherals, 0x4000_7000n)).toMatchObject({
      peripheralName: "CAN[1]",
      peripheralBase: 0x4000_7000n,
      registerName: "MCR",
    });
    expect(matchSvdAddress(svd.peripherals, 0x4000_9000n)).toMatchObject({
      peripheralName: "CANFD",
      registerName: "MCR",
    });
    expect(
      parseSvdPeripheralMap(
        `<device><peripherals><peripheral><dim>4294967295</dim><dimIncrement>4</dimIncrement><name>P[%s]</name><baseAddress>0</baseAddress></peripheral></peripherals></device>`,
        { maxExpandedChars: 4096 },
      ),
    ).toMatchObject(LIMIT);
  });

  it.each([
    ["0X40020C00", "0X400", "0X14"],
    ["+0x40020c00", "+1024", "+20"],
    ["+1073875968", "+64", "+0X14"],
    ["#1000000000000100000110000000000", "#10000000000", "#10100"],
    ["+0x100083K", "1k", "+20"],
  ])(
    "reads the CMSIS-SVD integer spellings %s, %s and %s, including on a derived peripheral",
    (base, blockSize, offset) => {
      const svd = svdMap(
        `<device><peripherals>
          <peripheral>
            <name>GPIOD</name>
            <baseAddress>${base}</baseAddress>
            <addressBlock><offset>0X0</offset><size>${blockSize}</size></addressBlock>
            <registers><register><name>IDR</name><addressOffset>${offset}</addressOffset><size>32</size></register></registers>
          </peripheral>
          <peripheral derivedFrom="GPIOD">
            <name>GPIOE</name>
            <baseAddress>0X40021000</baseAddress>
          </peripheral>
        </peripherals></device>`,
      );
      expect(svd.skipped).toEqual([]);
      expect(matchSvdAddress(svd.peripherals, 0x4002_0c14n)).toMatchObject({
        peripheralName: "GPIOD",
        peripheralBase: 0x4002_0c00n,
        registerOffset: 0x14n,
        registerName: "IDR",
      });
      expect(matchSvdAddress(svd.peripherals, 0x4002_1014n)).toMatchObject({
        peripheralName: "GPIOE",
        peripheralBase: 0x4002_1000n,
        registerOffset: 0x14n,
        registerName: "IDR",
      });
    },
  );

  it.each([
    "0x",
    "0b1",
    "#102",
    "-4",
    "++4",
    "0xFFQ",
    "4q",
    "4kk",
    "0x10000000000000000",
    "18446744073709551616",
    "18014398509481984k",
    `#1${"0".repeat(64)}`,
    `1${"0".repeat(20)}`,
  ])("skips a peripheral whose base address is %s", (base) => {
    expect(
      svdMap(
        `<device><peripherals><peripheral><name>BAD</name><baseAddress>${base}</baseAddress></peripheral></peripherals></device>`,
      ).skipped,
    ).toEqual([
      "Skipped CMSIS-SVD <peripheral> (BAD) without a valid non-negative <baseAddress>.",
    ]);
  });

  it("skips an address block whose size is out of range", () => {
    const children = Array.from(
      { length: 200 },
      (_, index) =>
        `<peripheral derivedFrom="HUGE"><name>C${String(index)}</name><baseAddress>0x${(0x4001_0000 + index * 0x100).toString(16)}</baseAddress></peripheral>`,
    ).join("");
    expect(
      svdMap(
        `<device><peripherals><peripheral><name>HUGE</name><baseAddress>0x40000000</baseAddress><addressBlock><offset>0</offset><size>0x1${"0".repeat(100_000)}</size></addressBlock></peripheral>${children}</peripherals></device>`,
      ).skipped,
    ).toContainEqual(expect.stringContaining("<addressBlock>"));
    const { peripherals } = svdMap(
      `<device><peripherals><peripheral><name>BAD_SPAN</name><baseAddress>0x30000000</baseAddress><addressBlock><offset>0x100</offset><size>0xffffffffffffffff</size></addressBlock></peripheral></peripherals></device>`,
    );
    expect(matchSvdAddress(peripherals, 0x3000_0020n)).toBeNull();
  });

  it("leaves a shared address unnamed whatever order the peripherals come in", () => {
    const peripheral = (name: string, register: string) =>
      `<peripheral><name>${name}</name><baseAddress>0x40000000</baseAddress><registers><register><name>${register}</name><addressOffset>0</addressOffset></register></registers></peripheral>`;
    const first = peripheral("PERIPH_FIRST", "DR_A");
    const second = peripheral("PERIPH_SECOND", "DR_B");
    const [forward, reversed] = [first + second, second + first].map((order) =>
      report(
        "riscv32",
        littleEndian(
          encodeRiscvU(0x37, 10, 0x40000),
          encodeRiscvI(0x03, 11, 2, 10, 0),
        ),
        {
          svdPeripherals: svdMap(
            `<device><peripherals>${order}</peripherals></device>`,
          ).peripherals,
        },
      ),
    );
    expect(forward).toEqual(reversed);
    expect(forward).toMatchObject({
      accesses: [
        {
          region_kind: "svd_peripheral",
          peripheral_name: null,
          peripheral_base: null,
          register_offset: null,
          register_name: null,
        },
      ],
      anomalies: [expect.stringContaining("PERIPH_FIRST, PERIPH_SECOND")],
    });
  });

  it("refuses a report whose repeated register names exceed max_representation_bytes", () => {
    const { peripherals: svdPeripherals } = svdMap(
      `<device><peripherals><peripheral><name>UART0</name><baseAddress>0x40000000</baseAddress><registers><register><name>${"R".repeat(900_000)}</name><addressOffset>0</addressOffset></register></registers></peripheral></peripherals></device>`,
    );
    const pair = [
      encodeRiscvU(0x37, 10, 0x40000),
      encodeRiscvI(0x03, 11, 2, 10, 0),
    ];
    expect(
      parse(
        "riscv32",
        littleEndian(...Array.from({ length: 512 }, () => pair).flat()),
        { svdPeripherals },
      ),
    ).toMatchObject({
      ok: false,
      error: {
        failure: { kind: "limit", limit: { name: "max_representation_bytes" } },
      },
    });
  });

  it("admits the two emitted copies of an escaped peripheral name at the exact JSON limit", () => {
    const name = '"'.repeat(40_000);
    const { peripherals: svdPeripherals } = svdMap(
      `<device><peripherals><peripheral><name>${name}</name><baseAddress>0x40013000</baseAddress><addressBlock><offset>0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral></peripherals></device>`,
      { maxExpandedChars: 100_000 },
    );
    const read = (maxRepresentationBytes: number) =>
      parse("riscv32", littleEndian(0x4001_37b7, 0x0007_a703), {
        baseAddressHex: "0x08000000",
        maxRepresentationBytes,
        svdPeripherals,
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
    expect(read(required - 1)).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "limit",
          limit: {
            name: "max_representation_bytes",
            maximum: required - 1,
            required,
          },
        },
      },
    });
  });

  it("counts JSON escaping of ambiguous peripheral names against max_representation_bytes", () => {
    const prefix = '"'.repeat(60_000);
    const { peripherals: svdPeripherals } = svdMap(
      `<device><peripherals>${["Z", "A"]
        .map(
          (suffix) =>
            `<peripheral><name>${prefix}${suffix}</name><baseAddress>0x40013000</baseAddress><addressBlock><offset>0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral>`,
        )
        .join("")}</peripherals></device>`,
      { maxExpandedChars: 300_000 },
    );
    expect(
      parse("riscv32", littleEndian(0x4001_37b7, 0x0007_a703), {
        baseAddressHex: "0x08000000",
        maxRepresentationBytes: 150_000,
        svdPeripherals,
      }),
    ).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "limit",
          limit: { name: "max_representation_bytes" },
        },
      },
    });
  });

  it("reports one anomaly for 4096 accesses to one ambiguous address with long names", () => {
    const prefix = "SHARED_".repeat(57_000);
    const { peripherals: svdPeripherals } = svdMap(
      `<device><peripherals>${["Z", "A"]
        .map(
          (suffix) =>
            `<peripheral><name>${prefix}${suffix}</name><baseAddress>0x40013000</baseAddress><addressBlock><offset>0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral>`,
        )
        .join("")}</peripherals></device>`,
      { maxExpandedChars: 1_500_000 },
    );
    const pairs = Array.from({ length: 4096 }, () => [
      0x4001_37b7, 0x0007_a703,
    ]);
    const started = performance.now();
    const parsed = report("riscv32", littleEndian(...pairs.flat()), {
      baseAddressHex: "0x08000000",
      maxRepresentationBytes: 4 * 1024 * 1024,
      svdPeripherals,
    });
    expect(performance.now() - started).toBeLessThan(500);
    expect(parsed.anomalies).toHaveLength(1);
    expect(parsed.accesses).toHaveLength(4096);
  });

  it("lists eight of 4000 matching peripherals and counts the rest", () => {
    const { peripherals: svdPeripherals } = svdMap(
      `<device><peripherals>${Array.from(
        { length: 4_000 },
        (_, index) =>
          `<peripheral><name>S${String(index)}</name><baseAddress>0x30000000</baseAddress></peripheral>`,
      ).join("")}</peripherals></device>`,
    );
    const pairs = Array.from({ length: 1_024 }, (_, index) => [
      encodeRiscvU(0x37, 10, 0x30000),
      encodeRiscvI(0x03, 11, 0, 10, index),
    ]);
    const parsed = report("riscv32", littleEndian(...pairs.flat()), {
      baseAddressHex: "0x08000000",
      svdPeripherals,
    });
    expect(parsed.accesses).toHaveLength(1_024);
    expect(parsed.anomalies).toHaveLength(1_024);
    expect(parsed.anomalies[0]).toBe(
      "Synthesized address 0x30000000 matches 4000 CMSIS-SVD peripherals (S0, S1, S10, S100, S1000, S1001, S1002, S1003, and 3992 more); peripheral_name and register_name remain null.",
    );
  });

  const registersMap = (
    registers: string,
    options?: Parameters<typeof parseSvdPeripheralMap>[1],
  ) =>
    parseSvdPeripheralMap(
      `<device><peripherals><peripheral><name>PWM0</name><baseAddress>0x4001c000</baseAddress><registers>${registers}</registers></peripheral></peripherals></device>`,
      options,
    );
  const register = (name: string, offset: string) =>
    `<register><name>${name}</name><addressOffset>${offset}</addressOffset></register>`;

  it("names registers inside nested clusters and cluster arrays", () => {
    const parsed = expectResultValue(
      registersMap(`${register("ENABLE", "0x500")}
        <cluster><dim>2</dim><dimIncrement>0x20</dimIncrement><name>SEQ[%s]</name><addressOffset>0x520</addressOffset>
          ${register("PTR", "0x0")}${register("CNT", "0x4")}
          <cluster><name>EVENTS</name><addressOffset>0x10</addressOffset>${register("END", "0x8")}</cluster>
        </cluster>`),
    );
    expect(parsed.skipped).toEqual([]);
    expect(
      [0x500n, 0x520n, 0x524n, 0x538n, 0x540n, 0x544n, 0x558n, 0x560n].map(
        (offset) =>
          matchSvdAddress(parsed.peripherals, 0x4001_c000n + offset)
            ?.registerName,
      ),
    ).toEqual([
      "ENABLE",
      "SEQ[0].PTR",
      "SEQ[0].CNT",
      "SEQ[0].EVENTS.END",
      "SEQ[1].PTR",
      "SEQ[1].CNT",
      "SEQ[1].EVENTS.END",
      null,
    ]);
  });

  it("names each instance of a register array inside a cluster array", () => {
    const parsed = expectResultValue(
      registersMap(`<cluster><dim>2</dim><dimIncrement>0x20</dimIncrement><name>CH[%s]</name><addressOffset>0x100</addressOffset>
        <register><dim>2</dim><dimIncrement>4</dimIncrement><name>CC%s</name><addressOffset>8</addressOffset></register>
      </cluster>`),
    );
    expect(parsed.skipped).toEqual([]);
    expect(
      [0x108n, 0x10cn, 0x128n, 0x12cn].map(
        (offset) =>
          matchSvdAddress(parsed.peripherals, 0x4001_c000n + offset)
            ?.registerName,
      ),
    ).toEqual(["CH[0].CC0", "CH[0].CC1", "CH[1].CC0", "CH[1].CC1"]);
  });

  it("leaves an address unnamed when two clusters describe it differently", () => {
    const parsed = expectResultValue(
      registersMap(
        ["SPI", "USART"]
          .map(
            (mode) =>
              `<cluster><name>${mode}</name><addressOffset>0</addressOffset>${register("CTRLA", "0")}</cluster>`,
          )
          .join(""),
      ),
    );
    expect(matchSvdAddress(parsed.peripherals, 0x4001_c000n)).toMatchObject({
      peripheralName: "PWM0",
      registerName: null,
    });
  });

  it("reports clusters it cannot expand and keeps their siblings", () => {
    const parsed = expectResultValue(
      registersMap(`<cluster><name>NOOFFSET</name>${register("A", "0")}</cluster>
        <cluster><dim>2</dim><name>NOINC[%s]</name><addressOffset>0</addressOffset>${register("A", "0")}</cluster>
        <cluster derivedFrom="BASE"><name>COPY</name><addressOffset>0x40</addressOffset></cluster>
        <cluster><name>BASE</name><addressOffset>0x80</addressOffset>${register("A", "4")}</cluster>`),
    );
    expect(parsed.skipped).toEqual([
      "Skipped <cluster> NOOFFSET in PWM0 without a <name> and valid <addressOffset>.",
      "Skipped <cluster> NOINC[%s] in PWM0 without a valid positive <dim> and <dimIncrement>.",
      "Registers that <cluster> COPY in PWM0 inherits with derivedFrom are not named.",
    ]);
    expect(matchSvdAddress(parsed.peripherals, 0x4001_c084n)).toMatchObject({
      registerName: "BASE.A",
    });
  });

  it("reads the children of a cluster array once for all its instances", () => {
    const parsed = expectResultValue(
      registersMap(`<cluster><dim>3</dim><dimIncrement>0x20</dimIncrement><name>CH[%s]</name><addressOffset>0</addressOffset>
        <cluster/><register/>${register("A", "4")}</cluster>`),
    );
    expect(parsed.skipped).toEqual([
      "Skipped <cluster> CH[0].unnamed in PWM0 without a <name> and valid <addressOffset>.",
      "Skipped <register> (unnamed) in PWM0 without a valid <addressOffset>.",
    ]);
  });

  it("charges cluster registers that fall outside the address space", () => {
    expect(
      registersMap(
        `<cluster><dim>4096</dim><dimIncrement>0x20</dimIncrement><name>CH[%s]</name><addressOffset>0x100</addressOffset>
          ${register("FAR", "0xffffffffffffff00").repeat(64)}</cluster>`,
        { maxExpandedChars: 500_000 },
      ),
    ).toMatchObject(LIMIT);
  });

  it("charges nested empty cluster arrays to max_svd_expanded_chars", () => {
    const array = (name: string, inner: string) =>
      `<cluster><dim>65536</dim><dimIncrement>4</dimIncrement><name>${name}%s</name><addressOffset>0</addressOffset>${inner}</cluster>`;
    expect(
      registersMap(array("A", array("B", array("C", ""))), {
        maxExpandedChars: 4096,
      }),
    ).toMatchObject(LIMIT);
  });
});
