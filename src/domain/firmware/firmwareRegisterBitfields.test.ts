import { describe, expect, it } from "vitest";
import { inspectFirmwareRegisterBitfields } from "./firmwareRegisterBitfieldsParser.js";
import { parseSvdBitfieldCatalog } from "./firmwareSvdBitfields.js";

export const SAMPLE_RCC_SVD_XML = `<?xml version="1.0" encoding="utf-8"?>
<device>
  <name>STM32_DEMO</name>
  <peripherals>
    <peripheral>
      <name>RCC</name>
      <baseAddress>0x40021000</baseAddress>
      <registers>
        <register>
          <name>CR</name>
          <addressOffset>0x00</addressOffset>
          <access>read-write</access>
          <fields>
            <field>
              <name>HSION</name>
              <bitOffset>0</bitOffset>
              <bitWidth>1</bitWidth>
              <access>read-write</access>
            </field>
            <field>
              <name>HSEON</name>
              <bitOffset>16</bitOffset>
              <bitWidth>1</bitWidth>
              <access>read-write</access>
              <enumeratedValues>
                <enumeratedValue><name>OFF</name><value>0</value></enumeratedValue>
                <enumeratedValue><name>ON</name><value>1</value></enumeratedValue>
              </enumeratedValues>
            </field>
            <field>
              <name>HSERDY</name>
              <bitOffset>17</bitOffset>
              <bitWidth>1</bitWidth>
              <access>read-only</access>
            </field>
          </fields>
        </register>
        <register>
          <name>CFGR</name>
          <addressOffset>0x04</addressOffset>
          <access>read-write</access>
          <fields>
            <field><name>SW</name><bitOffset>0</bitOffset><bitWidth>2</bitWidth></field>
          </fields>
        </register>
      </registers>
    </peripheral>
    <peripheral>
      <name>UNUSED_SPI1</name>
      <baseAddress>0x40013000</baseAddress>
      <registers>
        <register>
          <name>CR1</name>
          <addressOffset>0x00</addressOffset>
          <fields><field><name>SPE</name><bitOffset>6</bitOffset><bitWidth>1</bitWidth></field></fields>
        </register>
      </registers>
    </peripheral>
  </peripherals>
</device>`;

/**
 * ARM Thumb-2 sequence at base 0x0800_0000:
 * 0x00: LDR r0, [pc, #20]       (0x4805 -> pool @ 0x18 = 0x40021000 RCC.CR)
 * 0x02: LDR r1, [r0, #0]        (0x6801 -> mmio_load r1 = [0x40021000])
 * 0x04: ORR.W r1, r1, #0x10000  (0xF441 0x3180 -> set HSEON bit 16!)
 * 0x08: BIC.W r1, r1, #0x1      (0xF021 0x0101 -> clear HSION bit 0!)
 * 0x0C: STR r1, [r0, #0]        (0x6001 -> RMW store to 0x40021000)
 * 0x0E: LDR r2, [r0, #0]        (0x6802 -> poll load)
 * 0x10: TST.W r2, #0x20000      (0xF412 0x3F00 -> test HSERDY bit 17)
 * 0x14: BEQ -10 (to 0x0E)       (0xD0FB -> unbounded poll loop!)
 * 0x16: NOP                     (0xBF00)
 * 0x18: .word 0x40021000
 */
export const buildThumbRmwAndPollImage = (): Buffer => {
  const buf = Buffer.alloc(32, 0);
  buf.writeUInt16LE(0x4805, 0x00);
  buf.writeUInt16LE(0x6801, 0x02);
  buf.writeUInt16LE(0xf441, 0x04);
  buf.writeUInt16LE(0x3180, 0x06);
  buf.writeUInt16LE(0xf021, 0x08);
  buf.writeUInt16LE(0x0101, 0x0a);
  buf.writeUInt16LE(0x6001, 0x0c);
  buf.writeUInt16LE(0x6802, 0x0e);
  buf.writeUInt16LE(0xf412, 0x10);
  buf.writeUInt16LE(0x3f00, 0x12);
  buf.writeUInt16LE(0xd0fb, 0x14);
  buf.writeUInt16LE(0xbf00, 0x16);
  buf.writeUInt32LE(0x4002_1000, 0x18);
  return buf;
};

/**
 * RISC-V 32-bit sequence at base 0x8000_0000 accessing UART @ 0x4001_1000:
 * 0x00: LUI x10, 0x40011000      (0x40011537)
 * 0x04: LW  x11, 0(x10)          (0x0005a583)
 * 0x08: ORI x11, x11, 0x008      (0x0085e593)
 * 0x0c: SW  x11, 0(x10)          (0x00b52023)
 * 0x10: LW  x12, 4(x10)          (0x0045a603)
 * 0x14: ANDI x12, x12, 0x020     (0x02067613)
 * 0x18: ADDI x13, x13, -1        (0xfff68693 -> timeout counter decrement!)
 * 0x1c: BEQ x12, x0, -12 (0x10)  (0xfe060ae3)
 */
export const buildRiscvRmwAndGuardedPollImage = (): Buffer => {
  const buf = Buffer.alloc(32, 0);
  buf.writeUInt32LE(0x4001_1537, 0x00);
  buf.writeUInt32LE(0x0005_2583, 0x04);
  buf.writeUInt32LE(0x0085_e593, 0x08);
  buf.writeUInt32LE(0x00b5_2023, 0x0c);
  buf.writeUInt32LE(0x0045_2603, 0x10);
  buf.writeUInt32LE(0x0206_7613, 0x14);
  buf.writeUInt32LE(0xfff6_8693, 0x18);
  buf.writeUInt32LE(0xfe06_0ae3, 0x1c);
  return buf;
};

/**
 * MIPS32LE sequence at base 0x9fc0_0000 accessing PIC32/MIPS KSEG1 @ 0xbf80_6000:
 * 0x00: LUI $t0 ($8), 0xbf80     (0x3c08bf80)
 * 0x04: LW  $t1 ($9), 0x6000($8) (0x8d096000)
 * 0x08: ORI $t1 ($9), $9, 0x8000 (0x35298000)
 * 0x0c: SW  $t1 ($9), 0x6000($8) (0xad096000)
 */
export const buildMips32RmwImage = (): Buffer => {
  const buf = Buffer.alloc(16, 0);
  buf.writeUInt32LE(0x3c08_bf80, 0x00);
  buf.writeUInt32LE(0x8d09_6000, 0x04);
  buf.writeUInt32LE(0x3529_8000, 0x08);
  buf.writeUInt32LE(0xad09_6000, 0x0c);
  return buf;
};

describe("inspectFirmwareRegisterBitfields", () => {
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
      truncatedByScanBudget: false,
      svdCatalog: svd.value,
      maxOperations: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // 3 registers exist in SVD (RCC.CR, RCC.CFGR, UNUSED_SPI1.CR1), ONLY 1 touched!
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

  it("decodes RISC-V guarded status polling and MIPS32LE RMW via the same Micro-IR solver", () => {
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
      truncatedByScanBudget: false,
      svdCatalog: null,
      maxOperations: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(rvRes.ok).toBe(true);
    if (!rvRes.ok) return;
    expect(rvRes.value.counts.rmw_operation_count).toBe(1);
    expect(rvRes.value.counts.poll_loop_count).toBe(1);
    expect(rvRes.value.operations[1]?.has_timeout_guard).toBe(true);
    expect(rvRes.value.anomalies).toHaveLength(0);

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
      truncatedByScanBudget: false,
      svdCatalog: null,
      maxOperations: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(mipsRes.ok).toBe(true);
    if (!mipsRes.ok) return;
    expect(mipsRes.value.operations[0]).toMatchObject({
      kind: "read_modify_write",
      target_address: "0xbf806000",
      set_mask: "0x8000",
    });
  });

  it("flags write_to_read_only_bitfield and reserved_bits_modified anomalies", () => {
    const svd = parseSvdBitfieldCatalog({ svdXml: SAMPLE_RCC_SVD_XML });
    expect(svd.ok).toBe(true);
    if (!svd.ok) return;

    // Thumb: LDR r0, [pc, #8]; LDR r1, [pc, #8]; STR r1, [r0, #0] writing 0x0002_0004 (bit 17 HSERDY read-only + bit 2 reserved!)
    const buf = Buffer.alloc(16, 0);
    buf.writeUInt16LE(0x4801, 0x00); // r0 = [0x08] = 0x40021000
    buf.writeUInt16LE(0x4902, 0x02); // r1 = [0x0c] = 0x00020004
    buf.writeUInt16LE(0x6001, 0x04); // str r1, [r0, #0]
    buf.writeUInt16LE(0xbf00, 0x06);
    buf.writeUInt32LE(0x4002_1000, 0x08);
    buf.writeUInt32LE(0x0002_0004, 0x0c);

    const res = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/bad.bin",
      artifactSha256: "d".repeat(64),
      artifactSizeBytes: buf.length,
      architecture: "arm-thumb",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: buf,
      literalBytes: Buffer.alloc(0),
      truncatedByScanBudget: false,
      svdCatalog: svd.value,
      maxOperations: 64,
      maxRepresentationBytes: 1_048_576,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const codes = res.value.anomalies.map((a) => a.code);
    expect(codes).toContain("write_to_read_only_bitfield");
    expect(codes).toContain("reserved_bits_modified");
  });
});
