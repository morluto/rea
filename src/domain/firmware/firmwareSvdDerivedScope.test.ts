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

  it("bounds MMIO offset maps on deep peripheral override chains without uncharged quadratic copies", () => {
    const chain = Array.from({ length: 6_000 }, (_, i) => {
      const derived = i > 0 ? ` derivedFrom="P_${String(i - 1)}"` : "";
      const block =
        i === 0
          ? "<addressBlock><offset>0</offset><size>0x10000</size></addressBlock>"
          : "";
      return `<peripheral${derived}><name>P_${String(i)}</name><baseAddress>0x${(0x4000_0000 + i * 0x1_0000).toString(16)}</baseAddress>${block}<registers><register><name>R</name><addressOffset>0x${(i * 4).toString(16)}</addressOffset></register></registers></peripheral>`;
    }).join("");
    const parsed = parseSvdPeripheralMap(
      `<device><peripherals>${chain}</peripherals></device>`,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.peripherals).toHaveLength(6_000);
    const last = parsed.value.peripherals[5_999]!;
    expect(last.registers.size).toBe(1);
    expect(last.registers.get(BigInt(5_999 * 4))).toEqual({
      name: "R",
      sizeBits: null,
    });

    const distinctChain = Array.from({ length: 1_000 }, (_, i) => {
      const derived = i > 0 ? ` derivedFrom="D_${String(i - 1)}"` : "";
      return `<peripheral${derived}><name>D_${String(i)}</name><baseAddress>0x${(0x5000_0000 + i * 0x1_0000).toString(16)}</baseAddress><registers><register><name>R_${String(i)}</name><addressOffset>0x${(i * 4).toString(16)}</addressOffset></register></registers></peripheral>`;
    }).join("");
    const limited = parseSvdPeripheralMap(
      `<device><peripherals>${distinctChain}</peripherals></device>`,
    );
    expect(limited.ok).toBe(false);
    if (!limited.ok) {
      expect(limited.error.failure.kind).toBe("limit");
    }
  });

  it("resolves cross-peripheral register derivedFrom into a derived child peripheral without false cycle", () => {
    const svd = `<device><size>32</size><peripherals>
      <peripheral>
        <name>P</name>
        <baseAddress>0x40000000</baseAddress>
        <access>read-write</access>
        <registers>
          <register><name>SRC</name><addressOffset>0x0</addressOffset><fields>
            <field><name>EN</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field>
          </fields></register>
          <register derivedFrom="Q.SRC"><name>COPY</name><addressOffset>0x4</addressOffset></register>
        </registers>
      </peripheral>
      <peripheral derivedFrom="P">
        <name>Q</name>
        <baseAddress>0x40001000</baseAddress>
        <access>read-only</access>
      </peripheral>
    </peripherals></device>`;
    const cat = parseSvdBitfieldCatalog({ svdXml: svd });
    expect(cat.ok).toBe(true);
    if (cat.ok) {
      expect(cat.value.unresolvedDerivedFrom).toEqual([]);
      expect(fieldNames(cat, 0x4000_0004n)).toEqual(["EN"]);
      const pCopy = cat.value.byAddress.get(0x4000_0004n);
      expect(pCopy?.ambiguous).toBe(false);
      if (pCopy?.ambiguous === false) {
        expect(pCopy.spec.registerAccess).toBe("read-only");
        expect(pCopy.spec.fields[0]?.access).toBe("read-only");
      }
      expect(fieldNames(cat, 0x4000_1000n)).toEqual(["EN"]);
      expect(fieldNames(cat, 0x4000_1004n)).toEqual(["EN"]);
    }

    const mmio = parseSvdPeripheralMap(svd);
    expect(mmio.ok).toBe(true);
    if (mmio.ok) {
      expect(mmio.value.peripherals).toHaveLength(2);
      expect(mmio.value.peripherals[0]!.registers.get(0x4n)?.name).toBe("COPY");
      expect(mmio.value.peripherals[1]!.registers.get(0x4n)?.name).toBe("COPY");
    }
  });

  it("handles self-referential inherited register cycles cleanly while rejecting genuine peripheral cycles", () => {
    const regCycle = `<device><size>32</size><peripherals>
      <peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers>
        <register derivedFrom="Q.A"><name>A</name><addressOffset>0x0</addressOffset></register>
      </registers></peripheral>
      <peripheral derivedFrom="P"><name>Q</name><baseAddress>0x40001000</baseAddress></peripheral>
    </peripherals></device>`;
    const cat = parseSvdBitfieldCatalog({ svdXml: regCycle });
    expect(cat.ok).toBe(true);
    if (cat.ok) {
      expect(cat.value.byAddress.size).toBe(0);
      expect(cat.value.unresolvedDerivedFrom.length).toBeGreaterThan(0);
    }

    const periphCycle = `<device><peripherals>
      <peripheral derivedFrom="B"><name>A</name><baseAddress>0x40000000</baseAddress></peripheral>
      <peripheral derivedFrom="A"><name>B</name><baseAddress>0x40001000</baseAddress></peripheral>
    </peripherals></device>`;
    const errRes = parseSvdPeripheralMap(periphCycle);
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.error.failure.kind).toBe("malformed");
    }
  });
});
