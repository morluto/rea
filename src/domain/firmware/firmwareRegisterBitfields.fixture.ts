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
 * 0x00: LUI  x10, 0x40011000      (0x40011537)
 * 0x04: LW   x11, 0(x10)          (0x00052583)
 * 0x08: ORI  x11, x11, 0x008      (0x0085e593)
 * 0x0c: SW   x11, 0(x10)          (0x00b52023)
 * 0x10: LW   x12, 4(x10)          (0x00452603)
 * 0x14: ANDI x12, x12, 0x020      (0x02067613)
 * 0x18: ADDI x13, x13, -1         (0xfff68693 -> timeout counter decrement)
 * 0x1c: BEQ  x13, x0, +8 (0x24)   (0x00068463 -> observed timeout exit branch!)
 * 0x20: BEQ  x12, x0, -16 (0x10)  (0xfe0608e3 -> poll loop backedge)
 * 0x24: ADDI x0, x0, 0            (0x00000013)
 */
export const buildRiscvRmwAndGuardedPollImage = (): Buffer => {
  const buf = Buffer.alloc(40, 0);
  buf.writeUInt32LE(0x4001_1537, 0x00);
  buf.writeUInt32LE(0x0005_2583, 0x04);
  buf.writeUInt32LE(0x0085_e593, 0x08);
  buf.writeUInt32LE(0x00b5_2023, 0x0c);
  buf.writeUInt32LE(0x0045_2603, 0x10);
  buf.writeUInt32LE(0x0206_7613, 0x14);
  buf.writeUInt32LE(0xfff6_8693, 0x18);
  buf.writeUInt32LE(0x0006_8463, 0x1c);
  buf.writeUInt32LE(0xfe06_08e3, 0x20);
  buf.writeUInt32LE(0x0000_0013, 0x24);
  return buf;
};

export const buildMips32RmwImage = (): Buffer => {
  const buf = Buffer.alloc(16, 0);
  buf.writeUInt32LE(0x3c08_bf80, 0x00);
  buf.writeUInt32LE(0x8d09_6000, 0x04);
  buf.writeUInt32LE(0x3529_8000, 0x08);
  buf.writeUInt32LE(0xad09_6000, 0x0c);
  return buf;
};
