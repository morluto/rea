import { describe, expect, it } from "vitest";
import {
  matchSvdAddress,
  parseSvdBitfieldCatalog,
  parseSvdPeripheralMap,
} from "./firmwareSvdPeripherals.js";

const fieldNames = (
  cat: ReturnType<typeof parseSvdBitfieldCatalog>,
  addr: bigint,
): string[] | null => {
  if (!cat.ok) return null;
  const e = cat.value.byAddress.get(addr);
  return e?.ambiguous === false ? e.spec.fields.map((f) => f.name) : null;
};

describe("firmwareSvdBitfields derived width and pending field scope", () => {
  it("re-projects raw fields a narrower source width clipped when a derived register widens", () => {
    const svd = `<device><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><size>8</size><registers>
      <register><name>SRC</name><addressOffset>0x0</addressOffset><fields>
        <field><name>LO</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field>
        <field><name>HI12</name><bitOffset>12</bitOffset><bitWidth>1</bitWidth></field>
      </fields></register>
      <register derivedFrom="SRC"><name>WIDE</name><addressOffset>0x4</addressOffset><size>16</size></register>
    </registers></peripheral></peripherals></device>`;
    const cat = parseSvdBitfieldCatalog({ svdXml: svd });
    expect(cat.ok).toBe(true);
    expect(fieldNames(cat, 0x4000_0000n)).toEqual(["LO"]);
    expect(fieldNames(cat, 0x4000_0004n)).toEqual(["LO", "HI12"]);
    if (cat.ok) {
      const wide = cat.value.byAddress.get(0x4000_0004n);
      expect(wide?.ambiguous === false ? wide.spec.definedMask : null).toBe(
        0x1001n,
      );
    }
  });

  it("keeps a shared pending field ambiguous when registers resolve it to different sources", () => {
    const svd = `<device><size>32</size><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers>
      <register><name>BASE</name><addressOffset>0x0</addressOffset><fields>
        <field><name>SRC</name><bitOffset>0</bitOffset><bitWidth>2</bitWidth></field>
        <field derivedFrom="SRC"><name>DST</name><bitOffset>8</bitOffset></field>
      </fields></register>
      <register derivedFrom="BASE"><name>OVR</name><addressOffset>0x4</addressOffset><fields>
        <field><name>SRC</name><bitOffset>0</bitOffset><bitWidth>4</bitWidth></field>
      </fields></register>
      <register><name>USER</name><addressOffset>0x8</addressOffset><fields>
        <field derivedFrom="DST"><name>COPY</name><bitOffset>16</bitOffset></field>
      </fields></register>
    </registers></peripheral></peripherals></device>`;
    const cat = parseSvdBitfieldCatalog({ svdXml: svd });
    expect(cat.ok).toBe(true);
    if (!cat.ok) return;
    expect(fieldNames(cat, 0x4000_0008n)).toEqual([]);
    expect(cat.value.unresolvedDerivedFrom).toContain("P.USER.COPY->DST");
  });

  it("resolves cluster, dim, and derivedFrom registers in parseSvdPeripheralMap via the shared owner", () => {
    const svd = `<device><peripherals><peripheral>
      <name>TIM</name>
      <baseAddress>0x40000000</baseAddress>
      <addressBlock><offset>0</offset><size>0x200</size><usage>registers</usage></addressBlock>
      <registers>
        <register>
          <name>CR</name>
          <addressOffset>0x0</addressOffset>
          <size>32</size>
        </register>
        <register derivedFrom="CR">
          <name>CR_ALIAS</name>
          <addressOffset>0x4</addressOffset>
        </register>
        <cluster>
          <dim>2</dim>
          <dimIncrement>0x10</dimIncrement>
          <name>CH%s</name>
          <addressOffset>0x20</addressOffset>
          <register>
            <name>CTRL</name>
            <addressOffset>0x0</addressOffset>
            <size>16</size>
          </register>
        </cluster>
      </registers>
    </peripheral></peripherals></device>`;
    const parsed = parseSvdPeripheralMap(svd);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.peripherals).toHaveLength(1);
    const tim = parsed.value.peripherals[0]!;
    expect(tim.registers.get(0x4n)).toEqual({
      name: "CR_ALIAS",
      sizeBits: 32,
    });
    expect(tim.registers.get(0x20n)).toEqual({
      name: "CH0_CTRL",
      sizeBits: 16,
    });
    expect(tim.registers.get(0x30n)).toEqual({
      name: "CH1_CTRL",
      sizeBits: 16,
    });
    const m = matchSvdAddress(parsed.value.peripherals, 0x4000_0030n);
    expect(m).toEqual({
      ambiguous: false,
      candidatePeripherals: [],
      peripheralName: "TIM",
      peripheralBase: 0x4000_0000n,
      registerOffset: 0x30n,
      registerName: "CH1_CTRL",
    });
  });
});
