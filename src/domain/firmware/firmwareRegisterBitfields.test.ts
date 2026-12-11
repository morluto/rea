import { describe, expect, it } from "vitest";
import {
  buildMips32RmwImage,
  buildRiscvRmwAndGuardedPollImage,
  buildThumbRmwAndPollImage,
  SAMPLE_RCC_SVD_XML,
} from "./firmwareRegisterBitfields.fixture.js";
import { inspectFirmwareRegisterBitfields } from "./firmwareRegisterBitfieldsParser.js";
import { parseSvdBitfieldCatalog } from "./firmwareSvdPeripherals.js";

describe("inspectFirmwareRegisterBitfields core ISA & SVD slicing", () => {
  it("decodes ARM Thumb-2 RMW bitmasks, unbounded poll loops, and touch-only CMSIS-SVD slices", () => {
    const svd = parseSvdBitfieldCatalog({ svdXml: SAMPLE_RCC_SVD_XML });
    expect(svd.ok).toBe(true);
    if (!svd.ok) return;

    const img = buildThumbRmwAndPollImage();
    const res = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/stm32.bin",
      artifactSha256: "a".repeat(64),
      artifactSizeBytes: img.length,
      architecture: "arm-thumb",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: img,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 262_144,
      svdCatalog: svd.value,
      maxOperations: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.svd_slicing.total_svd_registers_parsed).toBe(3);
    expect(res.value.svd_slicing.touched_svd_registers_retained).toBe(1);
    expect(res.value.touched_svd_registers[0]?.register_name).toBe("CR");
    expect(res.value.touched_svd_registers[0]?.touched_field_names).toEqual([
      "HSEON",
      "HSERDY",
      "HSION",
    ]);

    const rmw = res.value.operations.find(
      (o) => o.kind === "read_modify_write",
    );
    expect(rmw?.set_mask).toBe("0x10000");
    expect(rmw?.cleared_mask).toBe("0x1");
    expect(rmw?.decoded_fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field_name: "HSEON",
          action: "set_bits",
          enumerated_name: "ON",
        }),
        expect.objectContaining({
          field_name: "HSION",
          action: "clear_bits",
        }),
      ]),
    );

    const poll = res.value.operations.find(
      (o) => o.kind === "status_poll_loop",
    );
    expect(poll?.has_timeout_guard).toBe(false);
    expect(poll?.poll_condition).toBe("wait_until_any_set");
    expect(
      res.value.anomalies.some((a) => a.code === "unbounded_mmio_poll_loop"),
    ).toBe(true);
  });
});

describe("inspectFirmwareRegisterBitfields multi-ISA polling and A32/MIPS streams", () => {
  it("decodes RISC-V guarded/unguarded polling, unrelated branch filtering, and MIPS32LE/ARM-A32 streams", () => {
    const rv = buildRiscvRmwAndGuardedPollImage();
    const rvRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/rv32.bin",
      artifactSha256: "b".repeat(64),
      artifactSizeBytes: rv.length,
      architecture: "riscv32",
      baseAddress: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: rv,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 262_144,
      svdCatalog: null,
      maxOperations: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(rvRes.ok).toBe(true);
    if (!rvRes.ok) return;
    expect(rvRes.value.counts.rmw_operation_count).toBe(1);
    expect(rvRes.value.counts.poll_loop_count).toBe(1);
    expect(rvRes.value.operations[1]?.has_timeout_guard).toBe(true);

    // Unconnected counter decrement + unrelated branch must NOT produce false guarded polls
    const rvUnrel = Buffer.alloc(24, 0);
    rvUnrel.writeUInt32LE(0x4001_1537, 0x00); // lui x10, 0x40011
    rvUnrel.writeUInt32LE(0x0045_2583, 0x04); // lw x11, 4(x10)
    rvUnrel.writeUInt32LE(0x0015_f613, 0x08); // andi x12, x11, 1
    rvUnrel.writeUInt32LE(0xfff6_8693, 0x0c); // addi x13, x13, -1 (no exit branch!)
    rvUnrel.writeUInt32LE(0xfe06_9ae3, 0x10); // bne x13, x0, 0x04 (branches on x13, NOT x12!)
    rvUnrel.writeUInt32LE(0xfe06_08e3, 0x14); // beq x12, x0, 0x04 (polls x12, unguarded!)
    const unrelRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/rv_unrel.bin",
      artifactSha256: "b".repeat(64),
      artifactSizeBytes: rvUnrel.length,
      architecture: "riscv32",
      baseAddress: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: rvUnrel,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 262_144,
      svdCatalog: null,
      maxOperations: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(unrelRes.ok).toBe(true);
    if (unrelRes.ok) {
      expect(unrelRes.value.counts.poll_loop_count).toBe(1);
      expect(unrelRes.value.operations[0]?.has_timeout_guard).toBe(false);
    }

    // ARM A32 LDR + TST + BEQ status polling
    const a32 = Buffer.alloc(20, 0);
    a32.writeUInt32LE(0xe59f_0008, 0x00); // ldr r0, [pc, #8] -> [0x10] = 0x40021000
    a32.writeUInt32LE(0xe590_1000, 0x04); // ldr r1, [r0, #0]
    a32.writeUInt32LE(0xe311_0001, 0x08); // tst r1, #1
    a32.writeUInt32LE(0x0aff_fffc, 0x0c); // beq 0x04
    a32.writeUInt32LE(0x4002_1000, 0x10);
    const a32Res = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/a32.bin",
      artifactSha256: "e".repeat(64),
      artifactSizeBytes: a32.length,
      architecture: "arm-a32",
      baseAddress: 0x0000_0000n,
      scanOffset: 0,
      scanBytes: a32,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 262_144,
      svdCatalog: null,
      maxOperations: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(a32Res.ok).toBe(true);
    if (a32Res.ok) {
      expect(a32Res.value.operations[0]).toMatchObject({
        kind: "status_poll_loop",
        target_address: "0x40021000",
        polled_mask: "0x1",
        has_timeout_guard: false,
      });
    }

    const mips = buildMips32RmwImage();
    const mipsRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/mips.bin",
      artifactSha256: "c".repeat(64),
      artifactSizeBytes: mips.length,
      architecture: "mips32le",
      baseAddress: 0x9fc0_0000n,
      scanOffset: 0,
      scanBytes: mips,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 262_144,
      svdCatalog: null,
      maxOperations: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(mipsRes.ok).toBe(true);
    if (mipsRes.ok) {
      expect(mipsRes.value.operations[0]?.set_mask).toBe("0x8000");
    }
  });
});

describe("inspectFirmwareRegisterBitfields register-state, width, RV64, and Thumb PC alignment", () => {
  it("tracks unified register mutations, ARM r0 unknown entry, halfword-aligned Thumb literals, RV64 LUI, and narrow SB width", () => {
    // Halfword-aligned base 0x08000002:
    // 0x00 (PC 0x08000002): ORR.W r2, r0, #1 (0xf040 0x0201) -> r0 is unknown on ARM entry, so r2 stays unknown!
    // 0x04 (PC 0x08000006): LDR r0, [pc, #12] (0x4803) -> Align(0x08000006 + 4, 4) = 0x08000008; +12 = 0x08000014 -> fileOff 0x12 = 0x40021000!
    // 0x06: ORR.W r0, r0, #4 (0xf040 0x0004) -> updates base addr r0 to 0x40021004!
    // 0x0a: MOVS r1, #2 (0x2102)
    // 0x0c: SUBS r1, #1 (0x3901) -> updates r1 to 1!
    // 0x0e: STR r2, [r0, #0] (0x6002) -> ignored because r2 is unknown!
    // 0x10: STR r1, [r0, #0] (0x6001) -> writes 0x1 to 0x40021004!
    // 0x12: .word 0x40021000
    const thumbBuf = Buffer.alloc(22, 0);
    thumbBuf.writeUInt16LE(0xf040, 0x00);
    thumbBuf.writeUInt16LE(0x0201, 0x02);
    thumbBuf.writeUInt16LE(0x4803, 0x04);
    thumbBuf.writeUInt16LE(0xf040, 0x06);
    thumbBuf.writeUInt16LE(0x0004, 0x08);
    thumbBuf.writeUInt16LE(0x2102, 0x0a);
    thumbBuf.writeUInt16LE(0x3901, 0x0c);
    thumbBuf.writeUInt16LE(0x6002, 0x0e);
    thumbBuf.writeUInt16LE(0x6001, 0x10);
    thumbBuf.writeUInt32LE(0x4002_1000, 0x12);

    const thumbRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/thumb_halfword.bin",
      artifactSha256: "1".repeat(64),
      artifactSizeBytes: thumbBuf.length,
      architecture: "arm-thumb",
      baseAddress: 0x0800_0002n,
      scanOffset: 0,
      scanBytes: thumbBuf,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 262_144,
      svdCatalog: null,
      maxOperations: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(thumbRes.ok).toBe(true);
    if (thumbRes.ok) {
      expect(thumbRes.value.operations).toHaveLength(1);
      expect(thumbRes.value.operations[0]).toMatchObject({
        kind: "direct_constant_write",
        target_address: "0x40021004",
        written_value: "0x1",
      });
    }

    // RV64 sign-extended LUI (0xfffffffffffff000), narrow SB masking (0x100 -> 0x0), and hardwired x0 protection
    const rv64Svd = parseSvdBitfieldCatalog({
      svdXml: `<device><name>RV64</name><peripherals><peripheral><name>SYS</name><baseAddress>0xfffffffffffff000</baseAddress><registers><register><name>CFG</name><addressOffset>0x0</addressOffset><fields><field><name>EN</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth><enumeratedValues><enumeratedValue><name>OFF</name><value>#0</value></enumeratedValue><enumeratedValue><name>ON</name><value>#1</value></enumeratedValue></enumeratedValues></field><field><name>HI</name><bitOffset>8</bitOffset><bitWidth>1</bitWidth></field></fields></register></registers></peripheral></peripherals></device>`,
    });
    expect(rv64Svd.ok).toBe(true);
    if (!rv64Svd.ok) return;

    const rv64 = Buffer.alloc(16, 0);
    rv64.writeUInt32LE(0xffff_f537, 0x00); // lui x10, 0xfffff -> 0xfffffffffffff000 on RV64
    rv64.writeUInt32LE(0x0005_2003, 0x04); // lw x0, 0(x10) -> must NOT clobber x0==0
    rv64.writeUInt32LE(0x1000_0593, 0x08); // addi x11, x0, 0x100
    rv64.writeUInt32LE(0x00b5_0023, 0x0c); // sb x11, 0(x10) -> 1-byte store writes 0x0, NOT touching bit 8 HI!
    const rv64Res = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/rv64.bin",
      artifactSha256: "2".repeat(64),
      artifactSizeBytes: rv64.length,
      architecture: "riscv64",
      baseAddress: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: rv64,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 262_144,
      svdCatalog: rv64Svd.value,
      maxOperations: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(rv64Res.ok).toBe(true);
    if (rv64Res.ok) {
      expect(rv64Res.value.operations[0]).toMatchObject({
        target_address: "0xfffffffffffff000",
        written_value: "0x0",
        decoded_fields: [
          {
            field_name: "EN",
            action: "write_value",
            numeric_value: "0x0",
            enumerated_name: "OFF",
          },
        ],
      });
    }
  });
});

describe("inspectFirmwareRegisterBitfields SVD inheritance, RMW combined effects, and representation budget", () => {
  it("supports device access inheritance, dim/cluster/register derivedFrom, co-located aliases, combined RMW set+clear, and pre-allocation budget checks", () => {
    const richSvdXml = `<?xml version="1.0" encoding="utf-8"?>
<device>
  <name>RICH</name>
  <access>read-only</access>
  <peripherals>
    <peripheral>
      <name>BASE_P</name>
      <baseAddress>0x40000000</baseAddress>
      <registers>
        <register>
          <name>TPL</name>
          <addressOffset>0x00</addressOffset>
          <access>read-write</access>
          <fields>
            <field>
              <name>MODE</name>
              <bitOffset>0</bitOffset>
              <bitWidth>2</bitWidth>
              <enumeratedValues>
                <enumeratedValue><name>ALT</name><value>#10</value></enumeratedValue>
              </enumeratedValues>
            </field>
          </fields>
        </register>
        <register derivedFrom="TPL">
          <name>CH%s</name>
          <dim>2</dim>
          <dimIncrement>0x4</dimIncrement>
          <addressOffset>0x10</addressOffset>
        </register>
        <cluster>
          <name>GRP</name>
          <addressOffset>0x20</addressOffset>
          <register>
            <name>RO_STAT</name>
            <addressOffset>0x00</addressOffset>
            <fields><field><name>RDY</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields>
          </register>
        </cluster>
        <register>
          <name>ALIAS_A</name>
          <addressOffset>0x30</addressOffset>
          <fields><field><name>A</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields>
        </register>
        <register>
          <name>ALIAS_B</name>
          <addressOffset>0x30</addressOffset>
          <fields><field><name>B</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields>
        </register>
      </registers>
    </peripheral>
    <peripheral derivedFrom="BASE_P">
      <name>DERIVED_P</name>
      <baseAddress>0x40001000</baseAddress>
    </peripheral>
  </peripherals>
</device>`;
    const svd = parseSvdBitfieldCatalog({ svdXml: richSvdXml });
    expect(svd.ok).toBe(true);
    if (!svd.ok) return;

    // RISC-V sequence touching:
    // 1) DERIVED_P.CH1 @ 0x40001014: RMW setting bit 1 (0x2) and clearing bit 0 (0x1) -> MODE emits set_bits 0x2 (ALT) + clear_bits 0x1!
    // 2) DERIVED_P.GRP_RO_STAT @ 0x40001020: direct write 1 -> inherits <device><access>read-only</access> -> write_to_read_only_bitfield!
    // 3) DERIVED_P.ALIAS_A / ALIAS_B @ 0x40001030: write 1 -> ambiguous_svd_register_address!
    const insns = [
      0x4000_1537, // lui x10, 0x40001
      0x0145_2583, // lw x11, 0x14(x10)
      0xffe5_f593, // andi x11, x11, -2 (clear bit 0)
      0x0025_e593, // ori x11, x11, 2 (set bit 1)
      0x00b5_2a23, // sw x11, 0x14(x10)
      0x0010_0613, // addi x12, x0, 1
      0x00c5_2023 | (0x1 << 25), // sw x12, 0x20(x10)
      0x00c5_2823 | (0x1 << 25), // sw x12, 0x30(x10)
    ];
    const buf = Buffer.alloc(insns.length * 4);
    insns.forEach((w, i) => buf.writeUInt32LE(w >>> 0, i * 4));

    const res = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/rich.bin",
      artifactSha256: "3".repeat(64),
      artifactSizeBytes: buf.length,
      architecture: "riscv32",
      baseAddress: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: buf,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 262_144,
      svdCatalog: svd.value,
      maxOperations: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.operations[0]?.register_name).toBe("CH1");
    expect(res.value.operations[0]?.decoded_fields).toEqual([
      {
        field_name: "MODE",
        bit_range: "[1:0]",
        action: "set_bits",
        numeric_value: "0x2",
        enumerated_name: "ALT",
      },
      {
        field_name: "MODE",
        bit_range: "[1:0]",
        action: "clear_bits",
        numeric_value: "0x1",
        enumerated_name: null,
      },
    ]);
    const codes = res.value.anomalies.map((a) => a.code);
    expect(codes).toContain("write_to_read_only_bitfield");
    expect(codes).toContain("ambiguous_svd_register_address");

    // Repeated writes with a large field name must fail closed on max_representation_bytes before allocation
    const bigField = "F".repeat(2000);
    const bigSvd = parseSvdBitfieldCatalog({
      svdXml: `<device><name>BIG</name><peripherals><peripheral><name>P</name><baseAddress>0x40001000</baseAddress><registers><register><name>R</name><addressOffset>0x14</addressOffset><fields><field><name>${bigField}</name><bitOffset>0</bitOffset><bitWidth>2</bitWidth></field></fields></register></registers></peripheral></peripherals></device>`,
    });
    expect(bigSvd.ok).toBe(true);
    if (bigSvd.ok) {
      const budgetRes = inspectFirmwareRegisterBitfields({
        artifactPath: "/fw/big.bin",
        artifactSha256: "4".repeat(64),
        artifactSizeBytes: buf.length,
        architecture: "riscv32",
        baseAddress: 0x8000_0000n,
        scanOffset: 0,
        scanBytes: buf,
        literalBytes: Buffer.alloc(0),
        maxScanBytes: 262_144,
        svdCatalog: bigSvd.value,
        maxOperations: 64,
        maxRepresentationBytes: 1_500,
      });
      expect(budgetRes.ok).toBe(false);
      if (!budgetRes.ok) {
        expect(budgetRes.error.failure.limit.name).toBe(
          "max_representation_bytes",
        );
      }
    }
  });
});

describe("inspectFirmwareRegisterBitfields follow-up invariants", () => {
  it("handles derived 64-bit size & RO overrides, SVD dim budget, A32 post-index, RV64 ADDIW, and split literals", () => {
    // 1) Huge <dim> and repeated derivedFrom <enumeratedValues> fail max_svd_expanded_chars before bulk copies
    const hugeDim = parseSvdBitfieldCatalog({
      svdXml: `<device><name>D</name><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers><register><name>R%s</name><dim>500</dim><dimIncrement>4</dimIncrement><addressOffset>0</addressOffset></register></registers></peripheral></peripherals></device>`,
      maxExpandedChars: 200,
    });
    expect(hugeDim.ok).toBe(false);

    const baseEvItems = Array.from(
      { length: 64 },
      (_, i) =>
        `<enumeratedValue><name>V${String(i)}</name><value>${String(i)}</value></enumeratedValue>`,
    ).join("");
    const derivedBlocks =
      `<enumeratedValues derivedFrom="E"><usage>read</usage></enumeratedValues>`.repeat(
        64,
      );
    const fanoutEnum = parseSvdBitfieldCatalog({
      svdXml: `<device><name>D</name><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers><register><name>R</name><addressOffset>0</addressOffset><size>32</size><fields><field><name>F</name><bitOffset>0</bitOffset><bitWidth>8</bitWidth><enumeratedValues><name>E</name>${baseEvItems}</enumeratedValues>${derivedBlocks}</field></fields></register></registers></peripheral></peripherals></device>`,
      maxExpandedChars: 4_096,
    });
    expect(fanoutEnum.ok).toBe(false);

    // 2) Derived register inherits 64-bit <size> over 32-bit device default, and RO override updates inherited fields
    const svd64 = parseSvdBitfieldCatalog({
      svdXml: `<device><name>D64</name><size>32</size><peripherals><peripheral><name>TIM</name><baseAddress>0x7ffffff0</baseAddress><registers><register><name>CNT64</name><addressOffset>0x0</addressOffset><size>64</size><access>read-write</access><fields><field><name>VAL</name><bitOffset>0</bitOffset><bitWidth>64</bitWidth></field></fields></register><register derivedFrom="CNT64"><name>SNAP64_RO</name><addressOffset>0xc</addressOffset><access>read-only</access></register></registers></peripheral></peripherals></device>`,
    });
    expect(svd64.ok).toBe(true);
    if (!svd64.ok) return;

    // RV64: LUI a0(x10), 0x80000 (0x80000537 -> 0xffffffff80000000); ADDIW a0, a0, -4 (0xffc5051b -> 0x7ffffffc = SNAP64_RO!);
    // ADDI a1(x11), x0, 5 (0x00500593); SD a1, 0(a0) (0x00b53023 -> 8-byte write to SNAP64_RO!)
    const rv64 = Buffer.alloc(16, 0);
    rv64.writeUInt32LE(0x8000_0537, 0);
    rv64.writeUInt32LE(0xffc5_051b, 4);
    rv64.writeUInt32LE(0x0050_0593, 8);
    rv64.writeUInt32LE(0x00b5_3023, 12);
    const rvRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/rv64_addiw.bin",
      artifactSha256: "5".repeat(64),
      artifactSizeBytes: rv64.length,
      architecture: "riscv64",
      baseAddress: 0x1000_0000n,
      scanOffset: 0,
      scanBytes: rv64,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 64,
      svdCatalog: svd64.value,
      maxOperations: 16,
      maxRepresentationBytes: 65_536,
    });
    expect(rvRes.ok).toBe(true);
    if (rvRes.ok) {
      expect(rvRes.value.operations[0]).toMatchObject({
        target_address: "0x7ffffffc",
        register_name: "SNAP64_RO",
        written_value: "0x5",
      });
      expect(rvRes.value.anomalies.map((a) => a.code)).toContain(
        "write_to_read_only_bitfield",
      );
    }

    // 3) A32 post-indexed STR r1, [r0], #4 (0xe4801004) writes to 0x40021000 then advances r0 to 0x40021004,
    //    AND reads literal pool constant straddling scanBytes/literalBytes boundary!
    const a32Full = Buffer.alloc(20, 0);
    a32Full.writeUInt32LE(0xe59f_0008, 0); // ldr r0, [pc, #8] -> fileOff 16 (straddles 17-byte split!)
    a32Full.writeUInt32LE(0xe3a0_1007, 4); // mov r1, #7
    a32Full.writeUInt32LE(0xe480_1004, 8); // str r1, [r0], #4 -> writes 0x40021000, r0 := 0x40021004
    a32Full.writeUInt32LE(0xe580_1000, 12); // str r1, [r0, #0] -> writes 0x40021004
    a32Full.writeUInt32LE(0x4002_1000, 16);
    const a32Res = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/a32_post.bin",
      artifactSha256: "6".repeat(64),
      artifactSizeBytes: a32Full.length,
      architecture: "arm-a32",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: a32Full.subarray(0, 17),
      literalBytes: a32Full.subarray(17),
      maxScanBytes: 17,
      svdCatalog: null,
      maxOperations: 16,
      maxRepresentationBytes: 65_536,
    });
    expect(a32Res.ok).toBe(true);
    if (a32Res.ok) {
      expect(a32Res.value.operations.map((o) => o.target_address)).toEqual([
        "0x40021000",
        "0x40021004",
      ]);
    }

    // 4) Split <enumeratedValues><usage>read</usage> vs <usage>write</usage> selects START for writes and READY for polls
    const splitEnumSvd = parseSvdBitfieldCatalog({
      svdXml: `<device><name>D</name><peripherals><peripheral><name>CMD</name><baseAddress>0x40021000</baseAddress><registers><register><name>CSR</name><addressOffset>0</addressOffset><size>32</size><fields><field><name>OP</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth><enumeratedValues><usage>read</usage><enumeratedValue><name>IDLE</name><value>0</value></enumeratedValue><enumeratedValue><name>READY</name><value>1</value></enumeratedValue></enumeratedValues><enumeratedValues><usage>write</usage><enumeratedValue><name>NOP</name><value>0</value></enumeratedValue><enumeratedValue><name>START</name><value>1</value></enumeratedValue></enumeratedValues></field></fields></register></registers></peripheral></peripherals></device>`,
    });
    expect(splitEnumSvd.ok).toBe(true);
    if (splitEnumSvd.ok) {
      // ARM A32: ldr r0, [pc, #20] (0x40021000); mov r1, #1; str r1, [r0]; poll: ldr r2, [r0]; tst r2, #1; beq poll
      const splitImg = Buffer.alloc(28, 0);
      splitImg.writeUInt32LE(0xe59f_0010, 0x00); // ldr r0, [pc, #16] -> [0x18] = 0x40021000
      splitImg.writeUInt32LE(0xe3a0_1001, 0x04); // mov r1, #1
      splitImg.writeUInt32LE(0xe580_1000, 0x08); // str r1, [r0, #0]
      splitImg.writeUInt32LE(0xe590_2000, 0x0c); // ldr r2, [r0, #0]
      splitImg.writeUInt32LE(0xe312_0001, 0x10); // tst r2, #1
      splitImg.writeUInt32LE(0x0aff_fffc, 0x14); // beq 0x0c
      splitImg.writeUInt32LE(0x4002_1000, 0x18);
      const splitRes = inspectFirmwareRegisterBitfields({
        artifactPath: "/fw/split_enum.bin",
        artifactSha256: "7".repeat(64),
        artifactSizeBytes: splitImg.length,
        architecture: "arm-a32",
        baseAddress: 0n,
        scanOffset: 0,
        scanBytes: splitImg,
        literalBytes: Buffer.alloc(0),
        maxScanBytes: 64,
        svdCatalog: splitEnumSvd.value,
        maxOperations: 16,
        maxRepresentationBytes: 65_536,
      });
      expect(splitRes.ok).toBe(true);
      if (splitRes.ok) {
        expect(splitRes.value.operations[0]?.decoded_fields[0]).toMatchObject({
          field_name: "OP",
          action: "write_value",
          enumerated_name: "START",
        });
        expect(splitRes.value.operations[1]?.decoded_fields[0]).toMatchObject({
          field_name: "OP",
          action: "poll_mask",
          enumerated_name: "READY",
        });
      }
    }
  });
});

describe("inspectFirmwareRegisterBitfields derived-field reuse and streaming operation cap", () => {
  it("reuses compatible derived register field arrays in O(1), charges narrowed field filters, and bounds raw decoded events by max_operations", () => {
    const baseFieldsXml = Array.from(
      { length: 64 },
      (_, i) =>
        `<field><name>F${String(i)}</name><bitOffset>${String(i % 32)}</bitOffset><bitWidth>1</bitWidth></field>`,
    ).join("");
    const sharedSvd = parseSvdBitfieldCatalog({
      svdXml: `<device><name>D</name><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers><register><name>BASE</name><addressOffset>0</addressOffset><size>32</size><fields>${baseFieldsXml}</fields></register><register derivedFrom="BASE"><name>ARR%s</name><dim>128</dim><dimIncrement>4</dimIncrement><addressOffset>0x10</addressOffset></register></registers></peripheral></peripherals></device>`,
    });
    expect(sharedSvd.ok).toBe(true);
    if (sharedSvd.ok) {
      const b = sharedSvd.value.byAddress.get(0x4000_0000n);
      const a0 = sharedSvd.value.byAddress.get(0x4000_0010n);
      const a1 = sharedSvd.value.byAddress.get(0x4000_0014n);
      expect(b?.ambiguous === false && a0?.ambiguous === false).toBe(true);
      if (
        b?.ambiguous === false &&
        a0?.ambiguous === false &&
        a1?.ambiguous === false
      ) {
        expect(a0.spec.fields).toBe(b.spec.fields);
        expect(a1.spec.fields).toBe(b.spec.fields);
      }
    }

    // Narrowing <size>8</size> forces filtering of inherited fields with msb >= 8, which must charge max_svd_expanded_chars
    const narrowedSvd = parseSvdBitfieldCatalog({
      svdXml: `<device><name>D</name><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers><register><name>BASE</name><addressOffset>0</addressOffset><size>32</size><fields>${Array.from({ length: 80 }, (_, i) => `<field><name>H${String(i)}</name><bitOffset>16</bitOffset><bitWidth>1</bitWidth></field>`).join("")}</fields></register><register derivedFrom="BASE"><name>N%s</name><dim>64</dim><dimIncrement>4</dimIncrement><addressOffset>0x10</addressOffset><size>8</size></register></registers></peripheral></peripherals></device>`,
      maxExpandedChars: 8_000,
    });
    expect(narrowedSvd.ok).toBe(false);

    // Thumb stream: MOVW r0, #0x1000; MOVT r0, #0x4002; MOVS r1, #1; followed by 4,000 `STR r1, [r0]` (0x6001)
    // With maxOperations: 1, decoder retains only 1 event and counts the remaining 3,999 omitted operations.
    const repeatStores = Buffer.alloc(10 + 4000 * 2, 0);
    repeatStores.writeUInt16LE(0xf241, 0); // movw r0, #0x1000
    repeatStores.writeUInt16LE(0x0000, 2);
    repeatStores.writeUInt16LE(0xf2c4, 4); // movt r0, #0x4002
    repeatStores.writeUInt16LE(0x0002, 6);
    repeatStores.writeUInt16LE(0x2101, 8); // movs r1, #1
    for (let i = 0; i < 4000; i += 1) {
      repeatStores.writeUInt16LE(0x6001, 10 + i * 2); // str r1, [r0, #0]
    }
    const cappedRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/repeat_str.bin",
      artifactSha256: "8".repeat(64),
      artifactSizeBytes: repeatStores.length,
      architecture: "arm-thumb",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: repeatStores,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: repeatStores.length,
      svdCatalog: null,
      maxOperations: 1,
      maxRepresentationBytes: 65_536,
    });
    expect(cappedRes.ok).toBe(true);
    if (cappedRes.ok) {
      expect(cappedRes.value.operations).toHaveLength(1);
      expect(cappedRes.value.counts.operation_count).toBe(1);
      expect(cappedRes.value.limitations.some((l) => l.includes("3999"))).toBe(
        true,
      );
    }
  });

  it("skips untouched SVD fields in O(1) via 64-bit lane indexing across dense byte writes", () => {
    const manyBit0Xml = Array.from(
      { length: 2000 },
      (_, i) =>
        `<field><name>B${String(i)}</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field>`,
    ).join("");
    const bit0Svd = parseSvdBitfieldCatalog({
      svdXml: `<device><name>D</name><peripherals><peripheral><name>P</name><baseAddress>0x40021000</baseAddress><registers><register><name>R</name><addressOffset>0</addressOffset><size>32</size><fields>${manyBit0Xml}</fields></register></registers></peripheral></peripherals></device>`,
    });
    expect(bit0Svd.ok).toBe(true);
    if (bit0Svd.ok) {
      const byteWrites = Buffer.alloc(10 + 256 * 2, 0);
      byteWrites.writeUInt16LE(0xf241, 0); // movw r0, #0x1003
      byteWrites.writeUInt16LE(0x0003, 2);
      byteWrites.writeUInt16LE(0xf2c4, 4); // movt r0, #0x4002
      byteWrites.writeUInt16LE(0x0002, 6);
      byteWrites.writeUInt16LE(0x2100, 8); // movs r1, #0
      for (let i = 0; i < 256; i += 1) {
        byteWrites.writeUInt16LE(0x7001, 10 + i * 2); // strb r1, [r0, #0]
      }
      const laneRes = inspectFirmwareRegisterBitfields({
        artifactPath: "/fw/lane3.bin",
        artifactSha256: "9".repeat(64),
        artifactSizeBytes: byteWrites.length,
        architecture: "arm-thumb",
        baseAddress: 0x0800_0000n,
        scanOffset: 0,
        scanBytes: byteWrites,
        literalBytes: Buffer.alloc(0),
        maxScanBytes: byteWrites.length,
        svdCatalog: bit0Svd.value,
        maxOperations: 512,
        maxRepresentationBytes: 512_000,
      });
      expect(laneRes.ok).toBe(true);
      if (laneRes.ok) {
        expect(laneRes.value.operations).toHaveLength(256);
        expect(laneRes.value.operations[0]?.decoded_fields).toEqual([]);
      }
    }
  });
});

describe("inspectFirmwareRegisterBitfields CMSIS-SVD inheritance, uint64 decimal, and shared enums", () => {
  it("inherits peripheral access/size defaults across derivedFrom, parses 20-digit RV64 decimal baseAddress, and resolves qualified shared enums", () => {
    // 1) Derived peripheral inherits BASE_P <access>read-only</access> and <size>64</size> over <device> read-write / 32-bit
    const derivedPeriphSvd = parseSvdBitfieldCatalog({
      svdXml: `<device><name>D</name><size>32</size><access>read-write</access><peripherals><peripheral><name>BASE_P</name><baseAddress>0x40010000</baseAddress><size>64</size><access>read-only</access><registers><register><name>ID</name><addressOffset>0x0</addressOffset><fields><field><name>REV</name><bitOffset>0</bitOffset><bitWidth>8</bitWidth></field></fields></register></registers></peripheral><peripheral derivedFrom="BASE_P"><name>DERIVED_P</name><baseAddress>0x40020000</baseAddress><registers><register><name>NEW_RO64</name><addressOffset>0x8</addressOffset><fields><field><name>HI</name><bitRange>[35:32]</bitRange></field></fields></register></registers></peripheral></peripherals></device>`,
    });
    expect(derivedPeriphSvd.ok).toBe(true);
    if (!derivedPeriphSvd.ok) return;
    const newRoSpec = derivedPeriphSvd.value.byAddress.get(0x4002_0008n);
    expect(newRoSpec?.ambiguous === false).toBe(true);
    if (newRoSpec?.ambiguous === false) {
      expect(newRoSpec.spec.registerAccess).toBe("read-only");
      expect(newRoSpec.spec.byteWidth).toBe(8);
      expect(newRoSpec.spec.fields[0]?.access).toBe("read-only");
    }

    // Thumb write to 0x4002000c (high word of 64-bit NEW_RO64, touching HI [35:32]) emits write_to_read_only_bitfield
    const roWrite = Buffer.alloc(12, 0);
    roWrite.writeUInt16LE(0xf240, 0); // movw r0, #0x000c
    roWrite.writeUInt16LE(0x000c, 2);
    roWrite.writeUInt16LE(0xf2c4, 4); // movt r0, #0x4002
    roWrite.writeUInt16LE(0x0002, 6);
    roWrite.writeUInt16LE(0x2105, 8); // movs r1, #5
    roWrite.writeUInt16LE(0x6001, 10); // str r1, [r0, #0]
    const roRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/derived_periph_ro.bin",
      artifactSha256: "a".repeat(64),
      artifactSizeBytes: roWrite.length,
      architecture: "arm-thumb",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: roWrite,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 64,
      svdCatalog: derivedPeriphSvd.value,
      maxOperations: 16,
      maxRepresentationBytes: 65_536,
    });
    expect(roRes.ok).toBe(true);
    if (roRes.ok) {
      expect(roRes.value.operations[0]?.decoded_fields[0]).toMatchObject({
        field_name: "HI",
        numeric_value: "0x5",
      });
      expect(roRes.value.anomalies.map((a) => a.code)).toContain(
        "write_to_read_only_bitfield",
      );
    }

    // 2) 20-digit unsigned 64-bit decimal RV64 <baseAddress>18446744073709547520</baseAddress> (= 0xfffffffffffff000)
    //    plus qualified cross-field / cross-register / cross-peripheral <enumeratedValues derivedFrom="P.R.SRC.E"/>
    //    and explicit reporting of unresolved enum derivedFrom references.
    const rv64DecSvd = parseSvdBitfieldCatalog({
      svdXml: `<device><name>RV64D</name><peripherals><peripheral><name>P</name><baseAddress>18446744073709547520</baseAddress><registers><register><name>R</name><addressOffset>0</addressOffset><size>32</size><fields><field><name>SRC</name><bitOffset>0</bitOffset><bitWidth>2</bitWidth><enumeratedValues><name>E</name><enumeratedValue><name>DIV1</name><value>1</value></enumeratedValue><enumeratedValue><name>DIV2</name><value>2</value></enumeratedValue></enumeratedValues></field><field><name>SIB</name><bitOffset>2</bitOffset><bitWidth>2</bitWidth><enumeratedValues derivedFrom="SRC.E"/></field></fields></register></registers></peripheral><peripheral><name>Q</name><baseAddress>18446744073709547524</baseAddress><registers><register><name>CTL</name><addressOffset>0</addressOffset><size>32</size><fields><field><name>MODE</name><bitOffset>0</bitOffset><bitWidth>2</bitWidth><enumeratedValues derivedFrom="P.R.SRC.E"/></field><field><name>BROKEN</name><bitOffset>4</bitOffset><bitWidth>1</bitWidth><enumeratedValues derivedFrom="NOPE.E"/></field></fields></register></registers></peripheral><peripheral><name>OVERFLOW64</name><baseAddress>18446744073709551616</baseAddress><registers><register><name>BAD</name><addressOffset>0</addressOffset></register></registers></peripheral></peripherals></device>`,
    });
    expect(rv64DecSvd.ok).toBe(true);
    if (!rv64DecSvd.ok) return;
    expect(rv64DecSvd.value.totalRegistersParsed).toBe(2);
    expect(rv64DecSvd.value.unresolvedDerivedFrom).toEqual([
      "Q.CTL.BROKEN->NOPE.E",
    ]);

    // RV64: LUI a0(x10), 0xfffff (0xfffff537 -> 0xfffffffffffff000);
    // ADDI a1(x11), x0, 9 (0x00900593 -> SRC=1 (DIV1), SIB=2 (DIV2)); SW a1, 0(a0) (0x00b52023 -> P.R);
    // ADDI a2(x12), x0, 2 (0x00200613 -> MODE=2 (DIV2)); SW a2, 4(a0) (0x00c52223 -> Q.CTL @ 0xfffffffffffff004)
    const rv64Buf = Buffer.alloc(20, 0);
    rv64Buf.writeUInt32LE(0xffff_f537, 0);
    rv64Buf.writeUInt32LE(0x0090_0593, 4);
    rv64Buf.writeUInt32LE(0x00b5_2023, 8);
    rv64Buf.writeUInt32LE(0x0020_0613, 12);
    rv64Buf.writeUInt32LE(0x00c5_2223, 16);
    const decRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/rv64_dec_enum.bin",
      artifactSha256: "b".repeat(64),
      artifactSizeBytes: rv64Buf.length,
      architecture: "riscv64",
      baseAddress: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: rv64Buf,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 64,
      svdCatalog: rv64DecSvd.value,
      maxOperations: 16,
      maxRepresentationBytes: 65_536,
    });
    expect(decRes.ok).toBe(true);
    if (decRes.ok) {
      expect(decRes.value.operations).toHaveLength(2);
      expect(decRes.value.operations[0]?.decoded_fields).toMatchObject([
        { field_name: "SRC", enumerated_name: "DIV1" },
        { field_name: "SIB", enumerated_name: "DIV2" },
      ]);
      expect(decRes.value.operations[1]?.decoded_fields).toMatchObject([
        { field_name: "MODE", enumerated_name: "DIV2" },
        { field_name: "BROKEN", enumerated_name: null },
      ]);
      expect(
        decRes.value.limitations.some((l) =>
          l.includes("Q.CTL.BROKEN->NOPE.E"),
        ),
      ).toBe(true);
    }
  });
});
