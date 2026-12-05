import { describe, expect, it } from "vitest";
import {
  firmwareMmioReportSchema,
  mmioAccessCountsMatch,
} from "./firmwareMmio.js";
import { parseFirmwareMmioSynthesis } from "./firmwareMmioSynthesisParser.js";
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

describe("parseFirmwareMmioSynthesis across hardware ISAs", () => {
  it("disassembles RISC-V RV32IMC LUI + LW/SW/ADDI mixed with 16-bit RVC instructions and binds CMSIS-SVD registers", () => {
    const svd = parseSvdPeripheralMap(`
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
    expect(svd.ok).toBe(true);
    if (!svd.ok) return;

    // Build mixed 32-bit + 16-bit RVC instruction stream (18 bytes)
    const buf = Buffer.alloc(18, 0);
    // 0x00: LUI a5 (x15), 0x40014 -> base 0x40014000 (sign-extended -0x800 reaches 0x40013800!)
    buf.writeUInt32LE(encodeRiscvU(0x37, 15, 0x40014), 0);
    // 0x04: RVC C.NOP (0x0001) - tests 2-byte mixed RVC alignment!
    buf.writeUInt16LE(0x0001, 4);
    // 0x06: LW a4 (x14), -0x800(a5) -> 0x40013800 (USART1.STATR)
    buf.writeUInt32LE(encodeRiscvI(0x03, 14, 2, 15, -0x800), 6);
    // 0x0a: SW a4 (x14), -0x7fc(a5) -> 0x40013804 (USART1.DATAR)
    buf.writeUInt32LE(encodeRiscvS(2, 15, 14, -0x7fc), 10);
    // 0x0e: LUI a0 (x10), 0x40004; C.LW? Let's test ADDI materialization to USART2.DATAR (0x40004404):
    // Replace 0x0e..0x15 with LUI + ADDI:
    const full = Buffer.alloc(22, 0);
    buf.copy(full, 0, 0, 14);
    full.writeUInt32LE(encodeRiscvU(0x37, 10, 0x40004), 14);
    full.writeUInt32LE(encodeRiscvI(0x13, 10, 0, 10, 0x404), 18);

    const parsed = parseFirmwareMmioSynthesis({
      artifact: {
        path: "/tmp/ch32v307.bin",
        sha256: "a".repeat(64),
        bytes: full.length,
      },
      architecture: "riscv32",
      baseAddressHex: "0x00000000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 16,
      mmioOnly: true,
      scanBytes: full,
      svdSupplied: true,
      svdPeripherals: svd.value.peripherals,
      svdSkipped: svd.value.skipped,
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const report = parsed.value;
    expect(firmwareMmioReportSchema.safeParse(report).success).toBe(true);
    expect(mmioAccessCountsMatch(report)).toBe(true);
    expect(report.decoder).toMatchObject({ decoded_instructions: 6 });
    expect(report.accesses).toHaveLength(3);
    expect(report.counts.loads).toBe(1);
    expect(report.counts.stores).toBe(1);
    expect(report.counts.address_materializations).toBe(1);
    expect(report.accesses[0]).toMatchObject({
      source: expect.objectContaining({ pattern: "lui+lw" }),
      access_kind: "load",
      access_width_bytes: 4,
      address: "0x40013800",
      peripheral_name: "USART1",
      register_name: "STATR",
    });
    expect(report.accesses[1]).toMatchObject({
      source: expect.objectContaining({ pattern: "lui+sw" }),
      access_kind: "store",
      address: "0x40013804",
      peripheral_name: "USART1",
      register_name: "DATAR",
    });
    expect(report.accesses[2]).toMatchObject({
      source: expect.objectContaining({ pattern: "lui+addi" }),
      access_kind: "address_materialization",
      address: "0x40004404",
      peripheral_name: "USART2",
      register_name: "DATAR",
    });
    expect(report.svd_profile).toEqual({
      supplied: true,
      peripheral_count: 2,
      matched_access_count: 3,
      exact_register_match_count: 3,
    });
  });

  it("disassembles MIPS32 big-endian KSEG1 LUI+ORI/SW including branch delay slots and physical SVD translation", () => {
    const svd = parseSvdPeripheralMap(`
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
    if (!svd.ok) throw svd.error;

    const buf = Buffer.alloc(16, 0);
    // 0x00: LUI $t0 ($8), 0xb802 -> 0x3c08b802 (KSEG1 virtual for physical 0x18020000)
    buf.writeUInt32BE(0x3c08_b802, 0);
    // 0x04: JR $ra (0x03e00008) - branch whose delay slot at 0x08 STILL executes with $t0 live!
    buf.writeUInt32BE(0x03e0_0008, 4);
    // 0x08 (delay slot): SW $a0 ($4), 0($t0) -> op=0x2b, rs=$8, rt=$4 -> 0xad040000 (phys 0x18020000 UART0.THR)
    buf.writeUInt32BE(0xad04_0000, 8);
    // 0x0c (after delay slot, $t0 must be cleared!): LW $v0 ($2), 4($t0) -> 0x8d020004 (must NOT synthesize!)
    buf.writeUInt32BE(0x8d02_0004, 12);

    const parsed = parseFirmwareMmioSynthesis({
      artifact: {
        path: "/tmp/ar9331_boot.bin",
        sha256: "b".repeat(64),
        bytes: buf.length,
      },
      architecture: "mips32be",
      baseAddressHex: "0xbfc00000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 16,
      mmioOnly: true,
      scanBytes: buf,
      svdSupplied: true,
      svdPeripherals: svd.value.peripherals,
      svdSkipped: [],
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.accesses).toHaveLength(1);
    expect(parsed.value.accesses[0]).toMatchObject({
      source: expect.objectContaining({ pattern: "lui+sw" }),
      access_kind: "store",
      address: "0xb8020000",
      physical_address: "0x18020000",
      region_kind: "svd_peripheral",
      peripheral_name: "UART0",
      register_name: "THR",
    });
  });

  it("disassembles PowerPC Book-E LIS+ORI+STW and ARM64 ADRP+LDR/STR peripheral accesses", () => {
    // PowerPC big-endian: LIS r3, 0xc3f9 (0x3c60c3f9); ORI r3, r3, 0x4000 (0x60634000); STW r4, 0x10(r3) (0x90830010)
    const ppc = Buffer.alloc(12, 0);
    ppc.writeUInt32BE(0x3c60_c3f9, 0);
    ppc.writeUInt32BE(0x6063_4000, 4);
    ppc.writeUInt32BE(0x9083_0010, 8);

    const ppcRes = parseFirmwareMmioSynthesis({
      artifact: {
        path: "/tmp/mpc5674.bin",
        sha256: "c".repeat(64),
        bytes: ppc.length,
      },
      architecture: "ppc32be",
      baseAddressHex: "0x00000000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 16,
      mmioOnly: true,
      scanBytes: ppc,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(ppcRes.ok).toBe(true);
    if (!ppcRes.ok) return;
    expect(ppcRes.value.accesses).toHaveLength(2);
    expect(ppcRes.value.accesses[0]).toMatchObject({
      source: expect.objectContaining({ pattern: "lis+ori" }),
      access_kind: "address_materialization",
      address: "0xc3f94000",
    });
    expect(ppcRes.value.accesses[1]).toMatchObject({
      source: expect.objectContaining({ pattern: "lis+ori+stw" }),
      access_kind: "store",
      address: "0xc3f94010",
    });

    // ARM64 at 0x00000000: ADRP x0, 0x09000000 (imm21 = 0x9000 -> immlo=0, immhi=0x2400 -> 0x90048000)
    // LDR w1, [x0, #0x18] -> size=10, V=0, opc=01, imm12=6 (6*4=0x18), rn=0, rt=1 -> 0xb9401801
    const a64 = Buffer.alloc(8, 0);
    a64.writeUInt32LE(0x9004_8000, 0);
    a64.writeUInt32LE(0xb940_1801, 4);

    const a64Res = parseFirmwareMmioSynthesis({
      artifact: {
        path: "/tmp/bl31.bin",
        sha256: "d".repeat(64),
        bytes: a64.length,
      },
      architecture: "arm64",
      baseAddressHex: "0x00000000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 16,
      mmioOnly: true,
      scanBytes: a64,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(a64Res.ok).toBe(true);
    if (!a64Res.ok) return;
    expect(a64Res.value.accesses).toHaveLength(1);
    expect(a64Res.value.accesses[0]).toMatchObject({
      source: expect.objectContaining({ pattern: "adrp+ldr" }),
      access_kind: "load",
      access_width_bytes: 4,
      address: "0x9000018",
      region_kind: "architectural_mmio",
    });
  });

  const parseArm64 = (
    words: readonly number[],
    mmioOnly: boolean,
    scanOffset = 0,
  ) => {
    const bytes = Buffer.alloc(words.length * 4);
    words.forEach((word, index) => bytes.writeUInt32LE(word, index * 4));
    return parseFirmwareMmioSynthesis({
      artifact: {
        path: "/tmp/arm64.bin",
        sha256: "e".repeat(64),
        bytes: scanOffset + bytes.length,
      },
      architecture: "arm64",
      baseAddressHex: scanOffset === 0 ? "0x00000000" : "0x40000000",
      scanOffset,
      maxScanBytes: 4096,
      maxWindowInstructions: 16,
      mmioOnly,
      scanBytes: bytes,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
  };

  it("synthesizes ARM64 peripheral addresses from MOVZ/MOVK and LDR (literal) constants", () => {
    // clang -O2 output for `while (*(u32 *)0x09000018 & 0x20) ; *(u32 *)0x09000000 = c;`
    const movRes = parseArm64(
      [
        0x5280_0308, // mov  w8, #0x18
        0x72a1_2008, // movk w8, #0x900, lsl #16
        0xb940_0109, // ldr  w9, [x8]
        0x372f_ffe9, // tbnz w9, #5, 0x8
        0x1200_1c08, // and  w8, w0, #0xff
        0x52a1_2009, // mov  w9, #0x9000000
        0xb900_0128, // str  w8, [x9]
        0xd65f_03c0, // ret
      ],
      true,
    );
    expect(movRes.ok).toBe(true);
    if (!movRes.ok) return;
    expect(movRes.value.accesses).toHaveLength(2);
    expect(movRes.value.accesses[0]).toMatchObject({
      source: expect.objectContaining({
        pattern: "movz+movk+ldr",
        high_mnemonic: "movz w8, #0x18; movk w8, #0x900, lsl #16",
      }),
      access_kind: "load",
      access_width_bytes: 4,
      address: "0x9000018",
      region_kind: "architectural_mmio",
    });
    expect(movRes.value.accesses[1]).toMatchObject({
      source: expect.objectContaining({ pattern: "movz+str" }),
      access_kind: "store",
      address: "0x9000000",
      region_kind: "architectural_mmio",
    });

    const literalRes = parseArm64(
      [
        0x5800_0080, // ldr x0, 0x10
        0xb940_0401, // ldr w1, [x0, #4]
        0xb900_0001, // str w1, [x0]
        0xd65f_03c0, // ret
        0x0900_0010, // .quad 0x9000010
        0x0000_0000,
      ],
      true,
    );
    expect(literalRes.ok).toBe(true);
    if (!literalRes.ok) return;
    expect(literalRes.value.accesses).toHaveLength(2);
    expect(literalRes.value.accesses[0]).toMatchObject({
      source: expect.objectContaining({
        pattern: "ldr_literal+ldr",
        high_mnemonic: "ldr x0, 0x10 (=0x9000010)",
      }),
      access_kind: "load",
      address: "0x9000014",
      region_kind: "architectural_mmio",
    });
    expect(literalRes.value.accesses[1]).toMatchObject({
      source: expect.objectContaining({ pattern: "ldr_literal+str" }),
      access_kind: "store",
      address: "0x9000010",
    });
  });

  it("applies MOVN and LDRSW extension and ignores MOVK without a producer or literals outside the scan", () => {
    const res = parseArm64(
      [
        0xf280_0203, // movk  x3, #0x10 (no tracked producer)
        0xb940_0064, // ldr   w4, [x3]
        0x9280_0005, // movn  x5, #0x0 -> 0xffffffffffffffff
        0xf29f_fe05, // movk  x5, #0xfff0
        0xb900_00bf, // str   wzr, [x5]
        0x9800_00a6, // ldrsw x6, 0x28
        0xb940_08c7, // ldr   w7, [x6, #8]
        0x5800_0888, // ldr   x8, 0x12c (outside the scanned bytes)
        0xb940_0109, // ldr   w9, [x8]
        0xd65f_03c0, // ret
        0x8000_0000, // .word 0x80000000
      ],
      false,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.accesses).toHaveLength(2);
    expect(res.value.accesses[0]).toMatchObject({
      source: expect.objectContaining({ pattern: "movn+movk+str" }),
      access_kind: "store",
      address: "0xfffffffffffffff0",
    });
    expect(res.value.accesses[1]).toMatchObject({
      source: expect.objectContaining({ pattern: "ldrsw_literal+ldr" }),
      access_kind: "load",
      address: "0xffffffff80000008",
    });
  });

  it("reads backward and zero-extended LDR Wt literals at a nonzero scan offset and drops truncated 8-byte literals", () => {
    const res = parseArm64(
      [
        0x8900_0020, // .word 0x89000020
        0x18ff_ffe1, // ldr w1, 0x40000100
        0xb940_0422, // ldr w2, [x1, #4]
        0x5800_0043, // ldr x3, 0x40000114 (only 4 of 8 bytes scanned)
        0xb940_0064, // ldr w4, [x3]
        0x0900_0000, // .word 0x9000000
      ],
      false,
      0x100,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.accesses).toHaveLength(1);
    expect(res.value.accesses[0]).toMatchObject({
      source: expect.objectContaining({
        pattern: "ldr_literal+ldr",
        high_mnemonic: "ldr w1, 0x40000100 (=0x89000020)",
      }),
      access_kind: "load",
      address: "0x89000024",
    });
  });

  it("resolves chained SVD derivedFrom, preserves addressBlock gaps, rejects cycles, and enforces override expansion budgets", () => {
    const svd = parseSvdPeripheralMap(`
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
    expect(svd.ok).toBe(true);
    if (!svd.ok) return;
    // Empty derivedFrom children share the immutable register map reference
    expect(svd.value.peripherals[1]!.registers).toBe(
      svd.value.peripherals[0]!.registers,
    );
    expect(svd.value.peripherals[2]!.registers).toBe(
      svd.value.peripherals[0]!.registers,
    );

    // Access at TIM_LEAF + 0x20 falls inside the [0x00..0x100) gap (not matched, filtered by mmio_only); TIM_LEAF + 0x100 matches CR1
    const buf = Buffer.alloc(12, 0);
    // LUI a0, 0x30002; LW a1, 0x20(a0); LW a2, 0x100(a0)
    buf.writeUInt32LE(encodeRiscvU(0x37, 10, 0x30002), 0);
    buf.writeUInt32LE(encodeRiscvI(0x03, 11, 2, 10, 0x20), 4);
    buf.writeUInt32LE(encodeRiscvI(0x03, 12, 2, 10, 0x100), 8);
    const parsed = parseFirmwareMmioSynthesis({
      artifact: { path: "/tmp/gap.bin", sha256: "e".repeat(64), bytes: 12 },
      architecture: "riscv32",
      baseAddressHex: "0x00000000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 16,
      mmioOnly: true,
      scanBytes: buf,
      svdSupplied: true,
      svdPeripherals: svd.value.peripherals,
      svdSkipped: [],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.accesses).toHaveLength(1);
    expect(parsed.value.accesses[0]).toMatchObject({
      address: "0x30002100",
      peripheral_name: "TIM_LEAF",
      register_name: "CR1",
    });

    // Cycle and missing derivedFrom fail closed
    const cycleSvd = parseSvdPeripheralMap(`
      <device><peripherals>
        <peripheral derivedFrom="B"><name>A</name><baseAddress>0x40000000</baseAddress></peripheral>
        <peripheral derivedFrom="A"><name>B</name><baseAddress>0x40001000</baseAddress></peripheral>
      </peripherals></device>
    `);
    expect(cycleSvd.ok).toBe(false);

    // Override merge charges maxExpandedChars before allocating merged map
    const overrideLimit = parseSvdPeripheralMap(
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
    );
    expect(overrideLimit.ok).toBe(false);
    if (!overrideLimit.ok)
      expect(overrideLimit.error.failure.kind).toBe("limit");
  });

  it("enforces producer age across ADDI chains, preserves zero immediates, tracks PowerPC r0/LWZU, and invalidates overwritten/branching state", () => {
    // 1. Producer age expires after maxWindowInstructions even with repeated ADDI
    const chain = Buffer.alloc(24, 0);
    chain.writeUInt32LE(encodeRiscvU(0x37, 10, 0x40004), 0); // LUI a0, 0x40004 (age 0)
    chain.writeUInt32LE(encodeRiscvI(0x13, 10, 0, 10, 4), 4); // age 1
    chain.writeUInt32LE(encodeRiscvI(0x13, 10, 0, 10, 4), 8); // age 2
    chain.writeUInt32LE(encodeRiscvI(0x13, 10, 0, 10, 4), 12); // age 3 -> expires when maxWindow=2!
    // Overwrite test: LUI a1, 0x40004; C.SLLI a1, 1 (0x0586); SW a2, 0(a1) -> must NOT synthesize
    chain.writeUInt32LE(encodeRiscvU(0x37, 11, 0x40004), 16);
    const rvOverwrite = Buffer.alloc(10, 0);
    rvOverwrite.writeUInt32LE(encodeRiscvU(0x37, 10, 0x40004), 0);
    rvOverwrite.writeUInt16LE(0x0506, 4); // c.slli a0 (x10), 1
    rvOverwrite.writeUInt32LE(encodeRiscvS(2, 10, 11, 0), 6); // sw a1, 0(a0)

    const chainRes = parseFirmwareMmioSynthesis({
      artifact: { path: "/tmp/age.bin", sha256: "f".repeat(64), bytes: 16 },
      architecture: "riscv32",
      baseAddressHex: "0x00000000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 2,
      mmioOnly: true,
      scanBytes: chain.subarray(0, 16),
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(chainRes.ok).toBe(true);
    if (chainRes.ok) expect(chainRes.value.accesses).toHaveLength(2);

    const ovRes = parseFirmwareMmioSynthesis({
      artifact: { path: "/tmp/ov.bin", sha256: "1".repeat(64), bytes: 10 },
      architecture: "riscv32",
      baseAddressHex: "0x00000000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 8,
      mmioOnly: true,
      scanBytes: rvOverwrite,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(ovRes.ok && ovRes.value.accesses).toEqual([]);

    // 2. PowerPC r0 materialization + LWZU base update + XORI rA overwrite
    // lis r0, 0xc3f9 (0x3c00c3f9); ori r3, r0, 0x4000 (0x60034000); lwzu r4, 4(r3) (0x84830004); lwz r5, 4(r3) (0x80a30004);
    // xori r3, r4, 1 (op=26, rS=4, rA=3 -> 0x68830001); lwz r6, 0(r3) (0x80c30000 -> must NOT match!)
    const ppc = Buffer.alloc(24, 0);
    ppc.writeUInt32BE(0x3c00_c3f9, 0);
    ppc.writeUInt32BE(0x6003_4000, 4);
    ppc.writeUInt32BE(0x8483_0004, 8);
    ppc.writeUInt32BE(0x80a3_0004, 12);
    ppc.writeUInt32BE(0x6883_0001, 16);
    ppc.writeUInt32BE(0x80c3_0000, 20);
    const ppcRes = parseFirmwareMmioSynthesis({
      artifact: { path: "/tmp/ppc.bin", sha256: "2".repeat(64), bytes: 24 },
      architecture: "ppc32be",
      baseAddressHex: "0x00000000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 16,
      mmioOnly: true,
      scanBytes: ppc,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(ppcRes.ok).toBe(true);
    if (ppcRes.ok) {
      expect(ppcRes.value.accesses.map((s) => s.address)).toEqual([
        "0xc3f94000",
        "0xc3f94004",
        "0xc3f94008",
      ]);
    }

    // 3. ARM64 ADRP + ADD #0 preservation, LDP Rt2 invalidation, and TBZ branch clear
    // 0x00: ADRP x0, 0x09000000 (0x90048000)
    // 0x04: ADD x0, x0, #0 (0x91000000)
    // 0x08: LDR w1, [x0, #0] (0xb9400001) -> matches 0x9000000!
    // 0x0c: LDP x2, x0, [sp, #0] (opc=10, V=0, index=10 signed-offset, L=1, imm7=0, Rt2=0, Rn=31, Rt=2 -> 0xa94003e2) -> invalidates x0!
    // 0x10: LDR w3, [x0, #4] (0xb9400403) -> must NOT match!
    // 0x14: ADRP x4, 0x09000000 (0x90048004)
    // 0x18: TBZ w5, #0, +8 (0x36000045) -> clears state!
    // 0x1c: LDR w6, [x4, #8] (0xb9400886) -> must NOT match!
    const a64 = Buffer.alloc(32, 0);
    a64.writeUInt32LE(0x9004_8000, 0);
    a64.writeUInt32LE(0x9100_0000, 4);
    a64.writeUInt32LE(0xb940_0001, 8);
    a64.writeUInt32LE(0xa940_03e2, 12);
    a64.writeUInt32LE(0xb940_0403, 16);
    a64.writeUInt32LE(0x9004_8004, 20);
    a64.writeUInt32LE(0x3600_0045, 24);
    a64.writeUInt32LE(0xb940_0886, 28);
    const a64Res = parseFirmwareMmioSynthesis({
      artifact: { path: "/tmp/a64.bin", sha256: "3".repeat(64), bytes: 32 },
      architecture: "arm64",
      baseAddressHex: "0x00000000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 16,
      mmioOnly: true,
      scanBytes: a64,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(a64Res.ok).toBe(true);
    if (a64Res.ok) {
      expect(a64Res.value.accesses.map((s) => s.address)).toEqual([
        "0x9000000",
      ]);
    }

    // 4. MIPS32 BEQL delay-slot execution + post-slot state clear
    // 0x00: LUI $t0 (8), 0xb802 (0x3c08b802)
    // 0x04: BEQL $t1 (9), $zero (0), +2 (op=0x14 -> 0x51200002)
    // 0x08: SW $t2 (10), 0($t0) (0xad0a0000) -> delay slot executes before clear!
    // 0x0c: SW $t2 (10), 4($t0) (0xad0a0004) -> after delay slot, cleared!
    const mips = Buffer.alloc(16, 0);
    mips.writeUInt32LE(0x3c08_b802, 0);
    mips.writeUInt32LE(0x5120_0002, 4);
    mips.writeUInt32LE(0xad0a_0000, 8);
    mips.writeUInt32LE(0xad0a_0004, 12);
    const mipsRes = parseFirmwareMmioSynthesis({
      artifact: { path: "/tmp/mips.bin", sha256: "4".repeat(64), bytes: 16 },
      architecture: "mips32le",
      baseAddressHex: "0x80000000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 16,
      mmioOnly: true,
      scanBytes: mips,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(mipsRes.ok).toBe(true);
    if (mipsRes.ok) {
      expect(mipsRes.value.accesses.map((s) => s.address)).toEqual([
        "0xb8020000",
      ]);
    }

    // 5. Preserves untouched source registers across PowerPC ADD, MIPS SPECIAL3 EXT, and ARM64 literal LDR
    const ppcAdd = Buffer.alloc(12, 0);
    ppcAdd.writeUInt32BE(0x3c60_c3f9, 0); // lis r3, 0xc3f9
    ppcAdd.writeUInt32BE(0x7c83_2a14, 4); // add r4, r3, r5
    ppcAdd.writeUInt32BE(0x90c3_0000, 8); // stw r6, 0(r3)
    const ppcAddRes = parseFirmwareMmioSynthesis({
      artifact: { path: "/tmp/ppcadd.bin", sha256: "5".repeat(64), bytes: 12 },
      architecture: "ppc32be",
      baseAddressHex: "0x00000000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 16,
      mmioOnly: true,
      scanBytes: ppcAdd,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(
      ppcAddRes.ok && ppcAddRes.value.accesses.map((s) => s.address),
    ).toEqual(["0xc3f90000"]);

    const mipsExt = Buffer.alloc(12, 0);
    mipsExt.writeUInt32LE(0x3c08_b802, 0); // lui $t0(8), 0xb802
    mipsExt.writeUInt32LE(0x7d49_4000, 4); // ext $t1(9), $t2(10), 0, 9 (msbd=8)
    mipsExt.writeUInt32LE(0xad0b_0000, 8); // sw $t3(11), 0($t0)
    const mipsExtRes = parseFirmwareMmioSynthesis({
      artifact: { path: "/tmp/mipsext.bin", sha256: "6".repeat(64), bytes: 12 },
      architecture: "mips32le",
      baseAddressHex: "0x80000000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 16,
      mmioOnly: true,
      scanBytes: mipsExt,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(
      mipsExtRes.ok && mipsExtRes.value.accesses.map((s) => s.address),
    ).toEqual(["0xb8020000"]);

    const a64Lit = Buffer.alloc(24, 0);
    a64Lit.writeUInt32LE(0x9004_8000, 0); // adrp x0, 0x09000000
    a64Lit.writeUInt32LE(0x5800_0002, 4); // ldr x2, .+0 (imm19 bits [15:10]=0)
    a64Lit.writeUInt32LE(0xb940_0001, 8); // ldr w1, [x0, #0] -> matches 0x9000000!
    // casa x0, x1, [x2] (size=11, 001000, o2=1, L=1 acquire, o1=1, Rs=0, o0=0, Rt2=31, Rn=2, Rt=1 -> 0xc8e07c41): overwrites Rs=x0!
    a64Lit.writeUInt32LE(0xc8e0_7c41, 12);
    a64Lit.writeUInt32LE(0xb940_0403, 16); // ldr w3, [x0, #4] -> must NOT match!
    const a64LitRes = parseFirmwareMmioSynthesis({
      artifact: { path: "/tmp/a64lit.bin", sha256: "7".repeat(64), bytes: 24 },
      architecture: "arm64",
      baseAddressHex: "0x00000000",
      scanOffset: 0,
      maxScanBytes: 4096,
      maxWindowInstructions: 16,
      mmioOnly: true,
      scanBytes: a64Lit,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(
      a64LitRes.ok && a64LitRes.value.accesses.map((s) => s.address),
    ).toEqual(["0x9000000"]);

    // 6. Deep child-first derivedFrom chain resolves iteratively without stack overflow, and inherited multi-block expansion charges budget
    const chainNodes: string[] = [];
    for (let i = 0; i < 1500; i += 1) {
      const attr = i < 1499 ? ` derivedFrom="N${String(i + 1)}"` : "";
      const blocks =
        i === 1499
          ? "<addressBlock><offset>0</offset><size>0x10</size></addressBlock><addressBlock><offset>0x100</offset><size>0x10</size></addressBlock>"
          : "";
      chainNodes.push(
        `<peripheral${attr}><name>N${String(i)}</name><baseAddress>0x${(0x4000_0000 + i * 0x1000).toString(16)}</baseAddress>${blocks}</peripheral>`,
      );
    }
    const deepXml = `<device><peripherals>${chainNodes.join("")}</peripherals></device>`;
    const deepOk = parseSvdPeripheralMap(deepXml);
    expect(deepOk.ok).toBe(true);
    const deepCapped = parseSvdPeripheralMap(deepXml, {
      maxExpandedChars: 16_384,
    });
    expect(deepCapped.ok).toBe(false);
    if (!deepCapped.ok) expect(deepCapped.error.failure.kind).toBe("limit");

    // 7. Oversized SVD numeric literals (>64-bit) are rejected before arbitrary-precision BigInt allocation or derivedFrom fan-out
    const hugeHex = `0x1${"0".repeat(100_000)}`;
    const hugeChildren = Array.from(
      { length: 200 },
      (_, idx) =>
        `<peripheral derivedFrom="HUGE"><name>C${String(idx)}</name><baseAddress>0x${(0x4001_0000 + idx * 0x100).toString(16)}</baseAddress></peripheral>`,
    ).join("");
    const hugeSvd = `<device><peripherals><peripheral><name>HUGE</name><baseAddress>0x40000000</baseAddress><addressBlock><offset>0</offset><size>${hugeHex}</size></addressBlock></peripheral>${hugeChildren}</peripherals></device>`;
    const hugeRes = parseSvdPeripheralMap(hugeSvd);
    expect(hugeRes.ok).toBe(true);
    if (hugeRes.ok) {
      expect(
        hugeRes.value.skipped.some((s) => s.includes("<addressBlock>")),
      ).toBe(true);
    }

    // 8. Peripheral whose declared <addressBlock> is rejected keeps empty blocks rather than inventing [0, 0x1000)
    const rejectedBlockSvd = `<device><peripherals><peripheral><name>BAD_SPAN</name><baseAddress>0x30000000</baseAddress><addressBlock><offset>0x100</offset><size>0xffffffffffffffff</size></addressBlock></peripheral></peripherals></device>`;
    const rejParsed = parseSvdPeripheralMap(rejectedBlockSvd);
    expect(rejParsed.ok).toBe(true);
    if (rejParsed.ok) {
      expect(
        matchSvdAddress(rejParsed.value.peripherals, 0x3000_0020n),
      ).toBeNull();
    }

    // 9. Competing SVD peripherals sharing an address remain unknown (order-independent) rather than guessing the first XML entry
    const svdOrderA = `
      <device><peripherals>
        <peripheral><name>PERIPH_FIRST</name><baseAddress>0x40000000</baseAddress><registers><register><name>DR_A</name><addressOffset>0</addressOffset></register></registers></peripheral>
        <peripheral><name>PERIPH_SECOND</name><baseAddress>0x40000000</baseAddress><registers><register><name>DR_B</name><addressOffset>0</addressOffset></register></registers></peripheral>
      </peripherals></device>`;
    const svdOrderB = `
      <device><peripherals>
        <peripheral><name>PERIPH_SECOND</name><baseAddress>0x40000000</baseAddress><registers><register><name>DR_B</name><addressOffset>0</addressOffset></register></registers></peripheral>
        <peripheral><name>PERIPH_FIRST</name><baseAddress>0x40000000</baseAddress><registers><register><name>DR_A</name><addressOffset>0</addressOffset></register></registers></peripheral>
      </peripherals></device>`;
    const mapA = parseSvdPeripheralMap(svdOrderA);
    const mapB = parseSvdPeripheralMap(svdOrderB);
    if (!mapA.ok) throw mapA.error;
    if (!mapB.ok) throw mapB.error;
    const sharedBuf = Buffer.alloc(8, 0);
    sharedBuf.writeUInt32LE(encodeRiscvU(0x37, 10, 0x40000), 0); // lui a0, 0x40000
    sharedBuf.writeUInt32LE(encodeRiscvI(0x03, 11, 2, 10, 0), 4); // lw a1, 0(a0)
    const runOrder = (peripherals: typeof mapA.value.peripherals) =>
      parseFirmwareMmioSynthesis({
        artifact: { path: "/tmp/shared.bin", sha256: "a".repeat(64), bytes: 8 },
        architecture: "riscv32",
        baseAddressHex: "0x00000000",
        scanOffset: 0,
        maxScanBytes: 64,
        maxWindowInstructions: 8,
        mmioOnly: true,
        scanBytes: sharedBuf,
        svdSupplied: true,
        svdPeripherals: peripherals,
        svdSkipped: [],
      });
    const outA = runOrder(mapA.value.peripherals);
    const outB = runOrder(mapB.value.peripherals);
    if (!outA.ok) throw outA.error;
    if (!outB.ok) throw outB.error;
    expect(outA.value).toEqual(outB.value);
    expect(outA.value.accesses[0]).toMatchObject({
      region_kind: "svd_peripheral",
      peripheral_name: null,
      peripheral_base: null,
      register_offset: null,
      register_name: null,
    });
    expect(
      outA.value.anomalies.some((a) =>
        a.includes("PERIPH_FIRST, PERIPH_SECOND"),
      ),
    ).toBe(true);

    // 10. Repeated long SVD register names across 512 LUI/LW pairs hit maxRepresentationBytes before 500 MB allocation
    const hugeRegName = "R".repeat(900_000);
    const hugeNameSvd = parseSvdPeripheralMap(
      `<device><peripherals><peripheral><name>UART0</name><baseAddress>0x40000000</baseAddress><registers><register><name>${hugeRegName}</name><addressOffset>0</addressOffset></register></registers></peripheral></peripherals></device>`,
    );
    if (!hugeNameSvd.ok) throw hugeNameSvd.error;
    const manyPairs = Buffer.alloc(512 * 8, 0);
    for (let i = 0; i < 512; i += 1) {
      manyPairs.writeUInt32LE(encodeRiscvU(0x37, 10, 0x40000), i * 8);
      manyPairs.writeUInt32LE(encodeRiscvI(0x03, 11, 2, 10, 0), i * 8 + 4);
    }
    const repRefused = parseFirmwareMmioSynthesis({
      artifact: {
        path: "/tmp/rep.bin",
        sha256: "b".repeat(64),
        bytes: manyPairs.length,
      },
      architecture: "riscv32",
      baseAddressHex: "0x00000000",
      scanOffset: 0,
      maxScanBytes: manyPairs.length,
      maxWindowInstructions: 8,
      mmioOnly: true,
      scanBytes: manyPairs,
      svdSupplied: true,
      svdPeripherals: hugeNameSvd.value.peripherals,
      svdSkipped: [],
    });
    expect(repRefused.ok).toBe(false);
    if (!repRefused.ok) {
      expect(repRefused.error.failure.kind).toBe("limit");
      if (repRefused.error.failure.kind === "limit") {
        expect(repRefused.error.failure.limit.name).toBe(
          "max_representation_bytes",
        );
      }
    }

    // Repeated ambiguous hits on two 400,000-char-prefix overlapping peripherals memoize
    // by integer rank and address without re-sorting or rebuilding 800,000-char dedup keys.
    const sharedPrefix = "SHARED_".repeat(57_000);
    const overlapLongXml = `<device><peripherals>
      <peripheral><name>${sharedPrefix}Z</name><baseAddress>0x40013000</baseAddress><addressBlock><offset>0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral>
      <peripheral><name>${sharedPrefix}A</name><baseAddress>0x40013000</baseAddress><addressBlock><offset>0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral>
    </peripherals></device>`;
    const overlapLongSvd = parseSvdPeripheralMap(overlapLongXml, {
      maxExpandedChars: 1_500_000,
    });
    expect(overlapLongSvd.ok).toBe(true);
    if (!overlapLongSvd.ok) return;

    const repeatedAmbStream = Buffer.alloc(4096 * 8, 0);
    for (let i = 0; i < 4096; i += 1) {
      repeatedAmbStream.writeUInt32LE(0x400137b7, i * 8);
      repeatedAmbStream.writeUInt32LE(0x0007a703, i * 8 + 4);
    }
    const t0 = performance.now();
    const ambFast = parseFirmwareMmioSynthesis({
      artifact: {
        path: "/fw/amb_fast.bin",
        sha256: "f".repeat(64),
        bytes: repeatedAmbStream.length,
      },
      architecture: "riscv32",
      baseAddressHex: "0x08000000",
      scanOffset: 0,
      maxScanBytes: repeatedAmbStream.length,
      maxWindowInstructions: 8,
      maxRepresentationBytes: 4 * 1024 * 1024,
      mmioOnly: true,
      scanBytes: repeatedAmbStream,
      svdSupplied: true,
      svdPeripherals: overlapLongSvd.value.peripherals,
      svdSkipped: [],
    });
    expect(ambFast.ok).toBe(true);
    expect(performance.now() - t0).toBeLessThan(500);
    if (ambFast.ok) {
      expect(ambFast.value.anomalies).toHaveLength(1);
      expect(ambFast.value.accesses).toHaveLength(4096);
    }

    // 11. 20,000 overlapping short-named SVD peripherals with 4,096 distinct byte loads
    // share one span match without multiplying 80M cached candidatePeripherals references;
    // ESP32-C3 mapped flash (0x42000000) is excluded from mmio_only while 0x60000000 MMIO is retained;
    // mid-instruction max_scan_bytes reports the scan limit rather than malformed/incomplete EOF bytes.
    const denseShortXml = `<device><peripherals>${Array.from(
      { length: 4_000 },
      (_, idx) =>
        `<peripheral><name>S${String(idx)}</name><baseAddress>0x30000000</baseAddress></peripheral>`,
    ).join("")}</peripherals></device>`;
    const denseShortMap = parseSvdPeripheralMap(denseShortXml);
    expect(denseShortMap.ok).toBe(true);
    if (denseShortMap.ok) {
      const distinctLoads = Buffer.alloc(1_024 * 8, 0);
      for (let i = 0; i < 1_024; i += 1) {
        distinctLoads.writeUInt32LE(encodeRiscvU(0x37, 10, 0x30000), i * 8);
        distinctLoads.writeUInt32LE(
          encodeRiscvI(0x03, 11, 0, 10, i & 0x7ff),
          i * 8 + 4,
        );
      }
      const boundedAmb = parseFirmwareMmioSynthesis({
        artifact: {
          path: "/fw/dense_amb.bin",
          sha256: "9".repeat(64),
          bytes: distinctLoads.length,
        },
        architecture: "riscv32",
        baseAddressHex: "0x08000000",
        scanOffset: 0,
        maxScanBytes: distinctLoads.length,
        maxWindowInstructions: 8,
        mmioOnly: true,
        scanBytes: distinctLoads,
        svdSupplied: true,
        svdPeripherals: denseShortMap.value.peripherals,
        svdSkipped: [],
      });
      expect(boundedAmb.ok).toBe(true);
      if (boundedAmb.ok) {
        expect(boundedAmb.value.accesses).toHaveLength(1_024);
        // Each anomaly names 8 of the 4,000 competing peripherals and counts the rest.
        expect(boundedAmb.value.anomalies).toHaveLength(1_024);
        expect(boundedAmb.value.anomalies[0]).toBe(
          "Synthesized address 0x30000000 matches 4000 CMSIS-SVD peripherals (S0, S1, S10, S100, S1000, S1001, S1002, S1003, and 3992 more); peripheral_name and register_name remain null.",
        );
      }
    }

    const espC3Buf = Buffer.alloc(16, 0);
    // 0x00..0x07: LUI a0, 0x42000; LW a1, 0(a0) -> ESP32-C3 mapped flash (must NOT be architectural_mmio)
    espC3Buf.writeUInt32LE(encodeRiscvU(0x37, 10, 0x42000), 0);
    espC3Buf.writeUInt32LE(encodeRiscvI(0x03, 11, 2, 10, 0), 4);
    // 0x08..0x0f: LUI a2, 0x60000; LW a3, 0(a2) -> ESP32-C3 UART0 MMIO (0x60000000)
    espC3Buf.writeUInt32LE(encodeRiscvU(0x37, 12, 0x60000), 8);
    espC3Buf.writeUInt32LE(encodeRiscvI(0x03, 13, 2, 12, 0), 12);
    const espC3Res = parseFirmwareMmioSynthesis({
      artifact: { path: "/fw/esp32c3.bin", sha256: "8".repeat(64), bytes: 16 },
      architecture: "riscv32",
      baseAddressHex: "0x40380000",
      scanOffset: 0,
      maxScanBytes: 16,
      maxWindowInstructions: 8,
      mmioOnly: true,
      scanBytes: espC3Buf,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(espC3Res.ok).toBe(true);
    if (espC3Res.ok) {
      expect(espC3Res.value.accesses.map((s) => s.address)).toEqual([
        "0x60000000",
      ]);
    }

    const mipsMidWindow = Buffer.alloc(8, 0);
    mipsMidWindow.writeUInt32BE(0x3c08_b802, 0);
    mipsMidWindow.writeUInt32BE(0xad04_0000, 4);
    const midWindowRes = parseFirmwareMmioSynthesis({
      artifact: { path: "/fw/mips8.bin", sha256: "7".repeat(64), bytes: 8 },
      architecture: "mips32be",
      baseAddressHex: "0xbfc00000",
      scanOffset: 0,
      maxScanBytes: 6,
      maxWindowInstructions: 8,
      mmioOnly: true,
      scanBytes: mipsMidWindow,
      svdSupplied: false,
      svdPeripherals: [],
      svdSkipped: [],
    });
    expect(midWindowRes.ok).toBe(true);
    if (midWindowRes.ok) {
      expect(
        midWindowRes.value.limitations.some((l) =>
          l.includes("max_scan_bytes (6)"),
        ),
      ).toBe(true);
      expect(
        midWindowRes.value.limitations.some((l) =>
          l.includes("do not form a complete instruction"),
        ),
      ).toBe(false);
    }
  });
});
