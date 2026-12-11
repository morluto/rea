import { describe, expect, it } from "vitest";
import { inspectFirmwareRegisterBitfields } from "./firmwareRegisterBitfieldsParser.js";
import { parseSvdBitfieldCatalog } from "./firmwareSvdPeripherals.js";

const packU32Le = (words: readonly number[]): Buffer => {
  const buf = Buffer.alloc(words.length * 4);
  for (let i = 0; i < words.length; i += 1) {
    buf.writeUInt32LE(words[i]! >>> 0, i * 4);
  }
  return buf;
};

const packU16Le = (halfwords: readonly number[]): Buffer => {
  const buf = Buffer.alloc(halfwords.length * 2);
  for (let i = 0; i < halfwords.length; i += 1) {
    buf.writeUInt16LE(halfwords[i]! & 0xffff, i * 2);
  }
  return buf;
};

describe("inspectFirmwareRegisterBitfields control-flow and predication", () => {
  it("does not report a false status poll when setMask forces tested bits nonzero", () => {
    const forcedImg = packU32Le([
      0xe301_0000, // movw r0, #0x1000
      0xe344_0002, // movt r0, #0x4002
      0xe590_1000, // loop: ldr r1, [r0]
      0xe381_1001, // orr r1, r1, #1
      0xe311_0001, // tst r1, #1
      0x0aff_fffb, // beq loop
    ]);
    const forcedRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/a32_forced.bin",
      artifactSha256: "1".repeat(64),
      artifactSizeBytes: forcedImg.length,
      architecture: "arm-a32",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: forcedImg,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: null,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(forcedRes.ok).toBe(true);
    if (!forcedRes.ok) return;
    expect(forcedRes.value.operations).toEqual([]);

    const unforcedImg = packU32Le([
      0xe301_0000,
      0xe344_0002,
      0xe590_1000,
      0xe381_1002, // orr r1, r1, #2
      0xe311_0001, // tst r1, #1
      0x0aff_fffb,
    ]);
    const unforcedRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/a32_unforced.bin",
      artifactSha256: "2".repeat(64),
      artifactSizeBytes: unforcedImg.length,
      architecture: "arm-a32",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: unforcedImg,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: null,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(unforcedRes.ok).toBe(true);
    if (!unforcedRes.ok) return;
    expect(unforcedRes.value.operations).toHaveLength(1);
    expect(unforcedRes.value.operations[0]?.polled_mask).toBe("0x1");
  });

  it("clears linear dataflow across RISC-V jumps, Thumb jumps, and MIPS32 delay-slot barriers", () => {
    const riscvImg = packU32Le([
      0x4002_1537, // 0x00: lui a0, 0x40021
      0x0010_0593, // 0x04: addi a1, x0, 1
      0x0080_006f, // 0x08: jal x0, +8 -> 0x10
      0x0020_0593, // 0x0c: addi a1, x0, 2 (unreachable)
      0x4002_1537, // 0x10: lui a0, 0x40021 (join target clears dead a1)
      0x00b5_2023, // 0x14: sw a1, 0(a0)
    ]);
    const rvRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/rv_jump.bin",
      artifactSha256: "3".repeat(64),
      artifactSizeBytes: riscvImg.length,
      architecture: "riscv32",
      baseAddress: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: riscvImg,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: null,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(rvRes.ok).toBe(true);
    if (rvRes.ok) expect(rvRes.value.operations).toEqual([]);

    const thumbJumpImg = packU16Le([
      0xf241,
      0x0000, // 0x00: movw r0, #0x1000
      0xf2c4,
      0x0002, // 0x04: movt r0, #0x4002
      0x2101, // 0x08: movs r1, #1
      0xe000, // 0x0a: b +0 -> 0x0e (skips 0x0c)
      0x2102, // 0x0c: movs r1, #2 (unreachable)
      0xf241,
      0x0000, // 0x0e: movw r0, #0x1000 (join clears r1)
      0xf2c4,
      0x0002, // 0x12: movt r0, #0x4002
      0x6001, // 0x16: str r1, [r0]
    ]);
    const thumbRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/thumb_jump.bin",
      artifactSha256: "4".repeat(64),
      artifactSizeBytes: thumbJumpImg.length,
      architecture: "arm-thumb",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: thumbJumpImg,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: null,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(thumbRes.ok).toBe(true);
    if (thumbRes.ok) expect(thumbRes.value.operations).toEqual([]);

    const mipsImg = packU32Le([
      0x3c08_b000, // 0x00: lui $t0, 0xb000
      0x2409_0007, // 0x04: addiu $t1, $zero, 7
      0x0bf0_0006, // 0x08: j 0xbfc00018
      0xad09_0000, // 0x0c: sw $t1, 0($t0) (delay slot: executes)
      0x240a_0009, // 0x10: addiu $t2, $zero, 9 (dead)
      0xad0a_0004, // 0x14: sw $t2, 4($t0) (dead)
      0x3c08_b000, // 0x18: lui $t0, 0xb000
      0xad0a_0008, // 0x1c: sw $t2, 8($t0)
    ]);
    const mipsRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/mips_jump.bin",
      artifactSha256: "5".repeat(64),
      artifactSizeBytes: mipsImg.length,
      architecture: "mips32le",
      baseAddress: 0xbfc0_0000n,
      scanOffset: 0,
      scanBytes: mipsImg,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: null,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(mipsRes.ok).toBe(true);
    if (!mipsRes.ok) return;
    expect(mipsRes.value.operations).toHaveLength(1);
    expect(mipsRes.value.operations[0]?.instruction_address).toBe("0xbfc0000c");
  });
});

describe("inspectFirmwareRegisterBitfields predication and deep iterative SVD", () => {
  it("does not synthesize unconditional MMIO writes from predicated ARM A32 or Thumb-2 IT instructions", () => {
    const a32PredImg = packU32Le([
      0xe301_0000, // movw r0, #0x1000
      0xe344_0002, // movt r0, #0x4002
      0x03a0_1001, // moveq r1, #1
      0x1580_1000, // strne r1, [r0]
      0xe3a0_2005, // mov r2, #5
      0x03a0_2009, // moveq r2, #9
      0xe580_2004, // str r2, [r0, #4]
    ]);
    const a32Res = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/a32_pred.bin",
      artifactSha256: "6".repeat(64),
      artifactSizeBytes: a32PredImg.length,
      architecture: "arm-a32",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: a32PredImg,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: null,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(a32Res.ok).toBe(true);
    if (a32Res.ok) expect(a32Res.value.operations).toEqual([]);

    const thumbItImg = packU16Le([
      0xf241,
      0x0000,
      0xf2c4,
      0x0002,
      0xbf0c, // ite eq
      0x2101, // moveq r1, #1
      0x6001, // strne r1, [r0]
    ]);
    const itRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/thumb_it.bin",
      artifactSha256: "7".repeat(64),
      artifactSizeBytes: thumbItImg.length,
      architecture: "arm-thumb",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: thumbItImg,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: null,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(itRes.ok).toBe(true);
    if (itRes.ok) expect(itRes.value.operations).toEqual([]);

    const thumbPldImg = packU16Le([
      0xf241,
      0x0000, // movw r0, #0x1000
      0xf2c4,
      0x0002, // movt r0, #0x4002
      0x2103, // movs r1, #3
      0xf892,
      0xf000, // pld [r2, #0]
      0xf812,
      0xf003, // pld [r2, r3]
      0x6001, // str r1, [r0]
    ]);
    const pldRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/thumb_pld.bin",
      artifactSha256: "8".repeat(64),
      artifactSizeBytes: thumbPldImg.length,
      architecture: "arm-thumb",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: thumbPldImg,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: null,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(pldRes.ok).toBe(true);
    if (pldRes.ok) {
      expect(pldRes.value.operations).toHaveLength(1);
      expect(pldRes.value.operations[0]?.written_value).toBe("0x3");
    }
  });

  it("resolves deep 3000-hop SVD derivedFrom register and peripheral chains iteratively without stack overflow", () => {
    const regXml: string[] = [
      `<register><name>R0</name><addressOffset>0x0</addressOffset><fields><field><name>EN</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields></register>`,
    ];
    for (let i = 1; i <= 3000; i += 1) {
      regXml.push(
        `<register derivedFrom="R${String(i - 1)}"><name>R${String(i)}</name><addressOffset>0x${(i * 4).toString(16)}</addressOffset></register>`,
      );
    }
    const periphXml: string[] = [
      `<peripheral><name>P0</name><baseAddress>0x40000000</baseAddress><registers>${regXml.join("")}</registers></peripheral>`,
      `<peripheral><name>Q0</name><baseAddress>0x50000000</baseAddress><registers><register><name>CR</name><addressOffset>0x0</addressOffset><fields><field><name>RDY</name><bitOffset>1</bitOffset><bitWidth>1</bitWidth></field></fields></register></registers></peripheral>`,
    ];
    for (let p = 1; p <= 2500; p += 1) {
      periphXml.push(
        `<peripheral derivedFrom="Q${String(p - 1)}"><name>Q${String(p)}</name><baseAddress>0x${(0x5000_0000 + p * 0x1000).toString(16)}</baseAddress></peripheral>`,
      );
    }
    const svdXml = `<device><name>DeepMcu</name><size>32</size><peripherals>${periphXml.join("")}</peripherals></device>`;
    const parsed = parseSvdBitfieldCatalog({
      svdXml,
      maxXmlNodes: 100_000,
      maxExpandedChars: 16_000_000,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.unresolvedDerivedFrom).toEqual([]);
    const tailReg = parsed.value.byAddress.get(0x4000_0000n + 3000n * 4n);
    expect(tailReg?.ambiguous).toBe(false);
    if (tailReg !== undefined && !tailReg.ambiguous) {
      expect(tailReg.spec.registerName).toBe("R3000");
      expect(tailReg.spec.fields[0]?.name).toBe("EN");
    }
    const tailPeriphReg = parsed.value.byAddress.get(
      0x5000_0000n + 2500n * 0x1000n,
    );
    expect(tailPeriphReg?.ambiguous).toBe(false);
    if (tailPeriphReg !== undefined && !tailPeriphReg.ambiguous) {
      expect(tailPeriphReg.spec.peripheralName).toBe("Q2500");
      expect(tailPeriphReg.spec.fields[0]?.name).toBe("RDY");
    }
  });
});

describe("inspectFirmwareRegisterBitfields SVD cluster budget, MIPS physical SVD, partial writes, and overlapping spans", () => {
  it("refuses 80000 x 500 empty singleton SVD clusters before 40M visits and resolves MIPS KSEG1 physical SVD bindings", () => {
    const emptyChildren = Array.from(
      { length: 500 },
      (_, i) =>
        `<cluster><name>E${String(i)}</name><addressOffset>0x0</addressOffset></cluster>`,
    ).join("");
    const bombXml = `<device><name>B</name><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers><cluster><name>OUTER%s</name><dim>80000</dim><dimIncrement>0x4</dimIncrement><addressOffset>0x0</addressOffset>${emptyChildren}</cluster></registers></peripheral></peripherals></device>`;
    const bombRes = parseSvdBitfieldCatalog({ svdXml: bombXml });
    expect(bombRes.ok).toBe(false);
    if (!bombRes.ok && bombRes.error.kind === "limit") {
      expect(bombRes.error.failure.limit.name).toBe("max_svd_expanded_chars");
    }

    // MIPS32LE KSEG1 access at 0xbf806000 binds physical SVD peripheral at 0x1f806000 while keeping virtual target_address
    const mipsPhysSvd = parseSvdBitfieldCatalog({
      svdXml: `<device><name>PIC32</name><peripherals><peripheral><name>PORTB</name><baseAddress>0x1f806000</baseAddress><registers><register><name>LATB</name><addressOffset>0x0</addressOffset><access>read-only</access><fields><field><name>LATB15</name><bitOffset>15</bitOffset><bitWidth>1</bitWidth></field></fields></register></registers></peripheral></peripherals></device>`,
    });
    expect(mipsPhysSvd.ok).toBe(true);
    if (!mipsPhysSvd.ok) return;

    const mipsImg = packU32Le([
      0x3c08_bf80, // lui $t0, 0xbf80
      0x3508_6000, // ori $t0, $t0, 0x6000 -> 0xbf806000
      0x8d09_0000, // lw $t1, 0($t0)
      0x3529_8000, // ori $t1, $t1, 0x8000
      0xad09_0000, // sw $t1, 0($t0)
    ]);
    const mipsRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/pic32.bin",
      artifactSha256: "9".repeat(64),
      artifactSizeBytes: mipsImg.length,
      architecture: "mips32le",
      baseAddress: 0x9fc0_0000n,
      scanOffset: 0,
      scanBytes: mipsImg,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: mipsPhysSvd.value,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(mipsRes.ok).toBe(true);
    if (!mipsRes.ok) return;
    expect(mipsRes.value.operations[0]).toMatchObject({
      target_address: "0xbf806000",
      peripheral_name: "PORTB",
      register_name: "LATB",
    });
    expect(mipsRes.value.touched_svd_registers[0]).toMatchObject({
      target_address: "0xbf806000",
      peripheral_name: "PORTB",
      register_name: "LATB",
      touched_field_names: ["LATB15"],
    });
    expect(mipsRes.value.anomalies.map((a) => a.code)).toContain(
      "write_to_read_only_bitfield",
    );
  });

  it("reports affected set/clear masks on partial sub-field writes and flags overlapping register spans as ambiguous", () => {
    const overlapSvd = parseSvdBitfieldCatalog({
      svdXml: `<device><name>OV</name><peripherals><peripheral><name>DMA</name><baseAddress>0x40000000</baseAddress><registers><register><name>DATA32</name><addressOffset>0x0</addressOffset><size>32</size><fields><field><name>WORD</name><bitOffset>0</bitOffset><bitWidth>32</bitWidth></field></fields></register><register><name>OVER32</name><addressOffset>0x10</addressOffset><size>32</size><fields><field><name>W</name><bitOffset>0</bitOffset><bitWidth>32</bitWidth></field></fields></register><register><name>ALIAS8</name><addressOffset>0x11</addressOffset><size>8</size><fields><field><name>B1</name><bitOffset>0</bitOffset><bitWidth>8</bitWidth></field></fields></register></registers></peripheral></peripherals></device>`,
    });
    expect(overlapSvd.ok).toBe(true);
    if (!overlapSvd.ok) return;

    // RISC-V:
    // 1) SB 0x12 to 0x40000001 (byte lane 1 of DATA32.WORD [31:0]) -> set_bits 0x1200 + clear_bits 0xed00 (NOT write_value!)
    // 2) SB 0x34 to 0x40000011 (covered by BOTH OVER32 @ 0x40000010 and ALIAS8 @ 0x40000011) -> ambiguous_svd_register_address!
    const rv = packU32Le([
      0x4000_0537, // lui a0(x10), 0x40000
      0x0120_0593, // addi a1(x11), x0, 0x12
      0x00b5_00a3, // sb a1, 1(a0) -> 0x40000001
      0x0340_0613, // addi a2(x12), x0, 0x34
      0x00c5_08a3, // sb a2, 0x11(a0) -> 0x40000011
    ]);
    const res = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/partial_overlap.bin",
      artifactSha256: "a".repeat(64),
      artifactSizeBytes: rv.length,
      architecture: "riscv32",
      baseAddress: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: rv,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: overlapSvd.value,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.operations[0]).toMatchObject({
      target_address: "0x40000001",
      register_name: "DATA32",
      written_value: "0x12",
      decoded_fields: [
        {
          field_name: "WORD",
          bit_range: "[31:0]",
          action: "set_bits",
          numeric_value: "0x1200",
          enumerated_name: null,
        },
        {
          field_name: "WORD",
          bit_range: "[31:0]",
          action: "clear_bits",
          numeric_value: "0xed00",
          enumerated_name: null,
        },
      ],
    });
    expect(res.value.operations[1]).toMatchObject({
      target_address: "0x40000011",
      peripheral_name: null,
      register_name: null,
      decoded_fields: [],
    });
    expect(res.value.anomalies).toContainEqual(
      expect.objectContaining({
        code: "ambiguous_svd_register_address",
        target_address: "0x40000011",
      }),
    );

    // 4,000 co-located register aliases + 8,000 repeated LW loads must reuse stored candidates in O(1) per load
    const manyAliases = Array.from(
      { length: 4_000 },
      (_, i) =>
        `<register><name>A${String(i)}</name><addressOffset>0x0</addressOffset></register>`,
    ).join("");
    const aliasSvd = parseSvdBitfieldCatalog({
      svdXml: `<device><name>AL</name><peripherals><peripheral><name>P</name><baseAddress>0x30000000</baseAddress><registers>${manyAliases}</registers></peripheral></peripherals></device>`,
    });
    expect(aliasSvd.ok).toBe(true);
    if (aliasSvd.ok) {
      const loadWords = [0x3000_0537]; // lui a0, 0x30000
      for (let i = 0; i < 8_000; i += 1) loadWords.push(0x0005_2583); // lw a1, 0(a0)
      const loadImg = packU32Le(loadWords);
      const loadRes = inspectFirmwareRegisterBitfields({
        artifactPath: "/fw/many_loads.bin",
        artifactSha256: "b".repeat(64),
        artifactSizeBytes: loadImg.length,
        architecture: "riscv32",
        baseAddress: 0x8000_0000n,
        scanOffset: 0,
        scanBytes: loadImg,
        literalBytes: Buffer.alloc(0),
        maxScanBytes: 65_536,
        svdCatalog: aliasSvd.value,
        maxOperations: 32,
        maxRepresentationBytes: 262_144,
      });
      expect(loadRes.ok).toBe(true);
    }
  });
});

describe("firmwareRegisterBitfields counter overwrite invalidation", () => {
  it("invalidates lastCounterStepByReg when an overwritten counter cannot guard a poll loop", () => {
    const pollSvd = parseSvdBitfieldCatalog({
      svdXml: `<device><name>PL</name><peripherals><peripheral><name>UART</name><baseAddress>0x40000000</baseAddress><registers><register><name>SR</name><addressOffset>0x0</addressOffset><fields><field><name>RXNE</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields></register></registers></peripheral></peripherals></device>`,
    });
    expect(pollSvd.ok).toBe(true);
    if (!pollSvd.ok) return;

    // Clobbered counter: ADDI a3,a3,-1; ADDI a3,x0,1; BEQ a3,x0,exit -> unguarded!
    const clobbered = packU32Le([
      0x4000_0537, // lui a0, 0x40000
      0x0005_2583, // loop: lw a1, 0(a0)
      0x0015_f593, // andi a1, a1, 1
      0xfff6_8693, // addi a3, a3, -1
      0x0010_0693, // addi a3, x0, 1 (overwrites stepped counter!)
      0x0006_8463, // beq a3, x0, +8 (exit)
      0xfe05_86e3, // beq a1, x0, -20 (loop)
      0x0000_8067, // exit: ret
    ]);
    const clobberedRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/clobbered_counter.bin",
      artifactSha256: "c".repeat(64),
      artifactSizeBytes: clobbered.length,
      architecture: "riscv32",
      baseAddress: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: clobbered,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: pollSvd.value,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(clobberedRes.ok).toBe(true);
    if (clobberedRes.ok) {
      expect(clobberedRes.value.operations[0]?.has_timeout_guard).toBe(false);
      expect(clobberedRes.value.anomalies.map((a) => a.code)).toContain(
        "unbounded_mmio_poll_loop",
      );
    }

    // Working control: NOP instead of overwriting a3 -> guarded!
    const preserved = packU32Le([
      0x4000_0537,
      0x0005_2583,
      0x0015_f593,
      0xfff6_8693,
      0x0000_0013, // nop
      0x0006_8463,
      0xfe05_86e3,
      0x0000_8067,
    ]);
    const preservedRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/preserved_counter.bin",
      artifactSha256: "d".repeat(64),
      artifactSizeBytes: preserved.length,
      architecture: "riscv32",
      baseAddress: 0x8000_0000n,
      scanOffset: 0,
      scanBytes: preserved,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: pollSvd.value,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(preservedRes.ok).toBe(true);
    if (preservedRes.ok) {
      expect(preservedRes.value.operations[0]?.has_timeout_guard).toBe(true);
      expect(preservedRes.value.anomalies).toEqual([]);
    }
  });
});
