import { describe, expect, it } from "vitest";
import { parseSvdBitfieldCatalog } from "./firmwareSvdBitfields.js";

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
});
