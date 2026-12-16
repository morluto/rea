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

  it("memoizes missing multi-part derivedFrom lookups across large dim arrays and deep ancestors", () => {
    const emptyChain = Array.from({ length: 6_000 }, (_, i) => {
      const derived = i > 0 ? ` derivedFrom="E_${String(i - 1)}"` : "";
      const block =
        i === 0
          ? "<addressBlock><offset>0</offset><size>0x100</size></addressBlock>"
          : "";
      return `<peripheral${derived}><name>E_${String(i)}</name><baseAddress>0x${(0x4000_0000 + i * 0x100).toString(16)}</baseAddress>${block}</peripheral>`;
    }).join("");
    const svd = `<device><peripherals>${emptyChain}
      <peripheral derivedFrom="E_5999"><name>LEAF</name><baseAddress>0x60000000</baseAddress><registers>
        <register derivedFrom="MISSING.R"><dim>5000</dim><dimIncrement>0x4</dimIncrement><name>ARR_%s</name><addressOffset>0x0</addressOffset></register>
      </registers></peripheral>
    </peripherals></device>`;
    const res = parseSvdPeripheralMap(svd);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.peripherals).toHaveLength(6_001);
    expect(res.value.skipped.length).toBeGreaterThan(0);

    const populatedAncestors = Array.from({ length: 25 }, (_, i) => {
      const derived = i > 0 ? ` derivedFrom="H_${String(i - 1)}"` : "";
      return `<peripheral${derived}><name>H_${String(i)}</name><baseAddress>0x${(0x7000_0000 + i * 0x100).toString(16)}</baseAddress><registers><register><name>BASE_${String(i)}</name><addressOffset>0x0</addressOffset></register></registers></peripheral>`;
    }).join("");
    const nonEmptyRes =
      parseSvdPeripheralMap(`<device><peripherals>${populatedAncestors}
      <peripheral derivedFrom="H_24"><name>HOLDER</name><baseAddress>0x71000000</baseAddress><registers>
        <register derivedFrom="H_24.NO_SUCH_REG"><dim>5000</dim><dimIncrement>0x4</dimIncrement><name>R_%s</name><addressOffset>0x10</addressOffset></register>
      </registers></peripheral>
    </peripherals></device>`);
    expect(nonEmptyRes.ok).toBe(true);
  });

  it("resolves inherited cluster-relative derivedFrom regardless of peripheral declaration order", () => {
    const svd = `<device><size>32</size><peripherals>
      <peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers>
        <register derivedFrom="Q.C.DST"><name>COPY</name><addressOffset>0x0</addressOffset></register>
      </registers></peripheral>
      <peripheral derivedFrom="A"><name>Q</name><baseAddress>0x40001000</baseAddress><registers>
        <cluster><name>C</name><addressOffset>0x10</addressOffset>
          <register derivedFrom="SRC"><name>DST</name><addressOffset>0x4</addressOffset></register>
        </cluster>
      </registers></peripheral>
      <peripheral><name>A</name><baseAddress>0x40002000</baseAddress><registers>
        <cluster><name>C</name><addressOffset>0x10</addressOffset>
          <register><name>SRC</name><addressOffset>0x0</addressOffset><fields>
            <field><name>BIT0</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field>
          </fields></register>
        </cluster>
      </registers></peripheral>
    </peripherals></device>`;
    const cat = parseSvdBitfieldCatalog({ svdXml: svd });
    expect(cat.ok).toBe(true);
    if (!cat.ok) return;
    expect(cat.value.unresolvedDerivedFrom).toEqual([]);
    expect(fieldNames(cat, 0x4000_0000n)).toEqual(["BIT0"]);
    expect(fieldNames(cat, 0x4000_1014n)).toEqual(["BIT0"]);
    expect(fieldNames(cat, 0x4000_2010n)).toEqual(["BIT0"]);
  });

  it("preserves declared MMIO register metadata and reports skipped when register derivedFrom is unresolved", () => {
    const svd = `<device><peripherals><peripheral>
      <name>UART</name><baseAddress>0x40000000</baseAddress>
      <addressBlock><offset>0</offset><size>0x100</size></addressBlock>
      <registers>
        <register derivedFrom="MISSING"><name>CTRL</name><addressOffset>0x8</addressOffset><size>16</size></register>
      </registers>
    </peripheral></peripherals></device>`;
    const parsed = parseSvdPeripheralMap(svd);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.peripherals[0]?.registers.get(0x8n)).toEqual({
      name: "CTRL",
      sizeBits: 16,
    });
    expect(parsed.value.skipped).toEqual([
      "Unresolved CMSIS-SVD derivedFrom reference UART.CTRL->MISSING; preserved declared register metadata without inherited attributes.",
    ]);
  });

  it("preserves cross-peripheral source register defaults across subsequent peripheral and register inheritance", () => {
    const svd = `<device><size>32</size><peripherals>
      <peripheral>
        <name>P</name><baseAddress>0x40000000</baseAddress><size>64</size><access>read-only</access>
        <registers>
          <register><name>SRC</name><addressOffset>0x0</addressOffset><fields>
            <field><name>LO</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field>
            <field><name>HI40</name><bitOffset>40</bitOffset><bitWidth>1</bitWidth></field>
          </fields></register>
        </registers>
      </peripheral>
      <peripheral>
        <name>Q</name><baseAddress>0x40001000</baseAddress><size>32</size><access>read-write</access>
        <registers>
          <register derivedFrom="P.SRC"><name>COPY</name><addressOffset>0x0</addressOffset></register>
          <register derivedFrom="COPY"><name>COPY2</name><addressOffset>0x8</addressOffset></register>
          <register><name>NATIVE</name><addressOffset>0x10</addressOffset><fields>
            <field><name>BIT0</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field>
          </fields></register>
        </registers>
      </peripheral>
      <peripheral derivedFrom="Q">
        <name>Z</name><baseAddress>0x40002000</baseAddress><size>16</size><access>write-only</access>
      </peripheral>
      <peripheral>
        <name>X</name><baseAddress>0x40003000</baseAddress><size>32</size><access>read-write</access>
        <registers>
          <register derivedFrom="Z.COPY"><name>VIA_Z</name><addressOffset>0x0</addressOffset></register>
        </registers>
      </peripheral>
    </peripherals></device>`;
    const cat = parseSvdBitfieldCatalog({ svdXml: svd });
    expect(cat.ok).toBe(true);
    if (!cat.ok) return;

    // Q.COPY, Q.COPY2, Z.COPY, and X.VIA_Z all preserve P.SRC's 64-bit read-only rules and upper HI40 field.
    for (const addr of [
      0x4000_1000n,
      0x4000_1008n,
      0x4000_2000n,
      0x4000_3000n,
    ]) {
      const entry = cat.value.byAddress.get(addr);
      expect(entry?.ambiguous).toBe(false);
      if (entry && !entry.ambiguous) {
        expect(entry.spec.byteWidth).toBe(8);
        expect(entry.spec.registerAccess).toBe("read-only");
        expect(entry.spec.fields.map((f) => f.name)).toEqual(["LO", "HI40"]);
        expect(entry.spec.fields.map((f) => f.access)).toEqual([
          "read-only",
          "read-only",
        ]);
      }
    }
    // Control: Z.NATIVE (not cross-peripheral derived) still follows Z's own 16-bit write-only defaults.
    const zNative = cat.value.byAddress.get(0x4000_2010n);
    expect(zNative?.ambiguous).toBe(false);
    if (zNative && !zNative.ambiguous) {
      expect(zNative.spec.byteWidth).toBe(2);
      expect(zNative.spec.registerAccess).toBe("write-only");
    }
  });

  it("rejects duplicate direct and dim-expanded peripheral names in bitfield catalog parsing", () => {
    const duplicateDirect = `<device><peripherals>
      <peripheral>
        <name>UART0</name><baseAddress>0x40000000</baseAddress>
        <registers>
          <register><name>CR</name><addressOffset>0x0</addressOffset><fields>
            <field><name>EN</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field>
          </fields></register>
        </registers>
      </peripheral>
      <peripheral>
        <name>UART0</name><baseAddress>0x40001000</baseAddress>
      </peripheral>
    </peripherals></device>`;
    const directRes = parseSvdBitfieldCatalog({ svdXml: duplicateDirect });
    expect(directRes.ok).toBe(false);
    if (!directRes.ok) {
      expect(directRes.error.kind).toBe("malformed");
      expect(directRes.error.message).toContain(
        "Duplicate CMSIS-SVD <peripheral> name UART0",
      );
    }

    const duplicateDimWithDerivedCluster = `<device><peripherals>
      <peripheral>
        <name>TIM%s</name><dim>2</dim><dimIncrement>0x400</dimIncrement>
        <baseAddress>0x40000000</baseAddress>
        <registers>
          <cluster><name>CH</name><addressOffset>0x0</addressOffset>
            <register><name>CR</name><addressOffset>0x0</addressOffset></register>
          </cluster>
        </registers>
      </peripheral>
      <peripheral>
        <name>TIM1</name><baseAddress>0x40002000</baseAddress>
        <registers>
          <cluster derivedFrom="TIM0.CH"><name>COPY</name><addressOffset>0x0</addressOffset></cluster>
        </registers>
      </peripheral>
    </peripherals></device>`;
    const dimRes = parseSvdBitfieldCatalog({
      svdXml: duplicateDimWithDerivedCluster,
    });
    expect(dimRes.ok).toBe(false);
    if (!dimRes.ok) {
      expect(dimRes.error.kind).toBe("malformed");
      expect(dimRes.error.message).toContain(
        "Duplicate CMSIS-SVD <peripheral> name TIM1",
      );
    }
  });

  it("reuses per-parent offset buckets and charges skipped overrides to prevent alias-override stalls", () => {
    // 1) Parent with 1,000 aliases at offset 0x00 + 200 siblings overriding 0x00
    //    resolves quickly in O(siblings + aliases) rather than O(siblings * aliases)
    //    while preserving strict offset-override semantics.
    const aliasSvd = `<device><peripherals>
      <peripheral>
        <name>BASE</name><baseAddress>0x40000000</baseAddress>
        <registers>
          <register><name>A_%s</name><dim>1000</dim><dimIncrement>0</dimIncrement><addressOffset>0x0</addressOffset></register>
        </registers>
      </peripheral>
      <peripheral derivedFrom="BASE">
        <name>S_%s</name><dim>200</dim><dimIncrement>0x100</dimIncrement>
        <baseAddress>0x40010000</baseAddress>
        <registers>
          <register><name>OVR</name><addressOffset>0x0</addressOffset></register>
        </registers>
      </peripheral>
    </peripherals></device>`;
    const aliasRes = parseSvdPeripheralMap(aliasSvd);
    expect(aliasRes.ok).toBe(true);
    if (aliasRes.ok) {
      expect(aliasRes.value.peripherals).toHaveLength(201);
      const match = matchSvdAddress(aliasRes.value.peripherals, 0x4001_0000n);
      expect(match?.ambiguous).toBe(false);
      if (match && !match.ambiguous) {
        expect(match.peripheralName).toBe("S_0");
        expect(match.registerName).toBe("OVR");
      }
    }

    // 2) Distinct overridden offsets still charge skipped bucket visits against maxExpandedChars.
    const distinctSvd = `<device><peripherals>
      <peripheral>
        <name>P</name><baseAddress>0x40000000</baseAddress>
        <registers>
          <register><name>R_%s</name><dim>400</dim><dimIncrement>4</dimIncrement><addressOffset>0x0</addressOffset></register>
        </registers>
      </peripheral>
      <peripheral derivedFrom="P">
        <name>C_%s</name><dim>40</dim><dimIncrement>0x1000</dimIncrement>
        <baseAddress>0x50000000</baseAddress>
        <registers>
          <register><name>O_%s</name><dim>400</dim><dimIncrement>4</dimIncrement><addressOffset>0x0</addressOffset></register>
        </registers>
      </peripheral>
    </peripherals></device>`;
    const capped = parseSvdPeripheralMap(distinctSvd, {
      maxExpandedChars: 20_000,
    });
    expect(capped.ok).toBe(false);
    if (!capped.ok) {
      expect(capped.error.kind).toBe("limit");
    }
  });

  it("charges unresolved derivedFrom diagnostic strings against max_svd_expanded_chars before retention", () => {
    const longMissing = `MISSING_${"X".repeat(32_768)}`;
    const svd = `<device><peripherals>
      <peripheral derivedFrom="${longMissing}">
        <name>P_%s</name><dim>512</dim><dimIncrement>0x100</dimIncrement>
        <baseAddress>0x40000000</baseAddress>
      </peripheral>
    </peripherals></device>`;
    const cat = parseSvdBitfieldCatalog({
      svdXml: svd,
      maxExpandedChars: 200_000,
    });
    expect(cat.ok).toBe(false);
    if (!cat.ok) {
      expect(cat.error.kind).toBe("limit");
    }
  });

  it("preserves enclosing cluster access and width defaults when deriving a nested cluster while honoring explicit overrides", () => {
    const svd = `<device><size>32</size><access>read-write</access><peripherals>
      <peripheral>
        <name>P</name>
        <baseAddress>0x40000000</baseAddress>
        <registers>
          <cluster derivedFrom="A.SUB">
            <name>B</name>
            <addressOffset>0x100</addressOffset>
          </cluster>
          <cluster derivedFrom="A.SUB">
            <name>B_OVR</name>
            <addressOffset>0x200</addressOffset>
            <access>write-only</access>
            <size>32</size>
          </cluster>
          <cluster>
            <name>A</name>
            <addressOffset>0x0</addressOffset>
            <access>read-only</access>
            <size>64</size>
            <cluster>
              <name>SUB</name>
              <addressOffset>0x10</addressOffset>
              <register>
                <name>R</name>
                <addressOffset>0x0</addressOffset>
                <fields>
                  <field><name>HI</name><bitOffset>40</bitOffset><bitWidth>4</bitWidth></field>
                </fields>
              </register>
            </cluster>
          </cluster>
        </registers>
      </peripheral>
    </peripherals></device>`;
    const cat = parseSvdBitfieldCatalog({ svdXml: svd });
    expect(cat.ok).toBe(true);
    if (!cat.ok) return;
    expect(cat.value.unresolvedDerivedFrom).toEqual([]);
    // Source A.SUB.R at 0x40000010 keeps read-only and 64-bit HI field.
    const src = cat.value.byAddress.get(0x4000_0010n);
    expect(src?.ambiguous).toBe(false);
    if (src?.ambiguous === false) {
      expect(src.spec.registerAccess).toBe("read-only");
      expect(src.spec.byteWidth).toBe(8);
      expect(src.spec.fields.map((f) => f.name)).toEqual(["HI"]);
    }
    // Derived top-level B.R at 0x40000100 (declared BEFORE A!) inherits A's read-only and 64-bit rules.
    const copied = cat.value.byAddress.get(0x4000_0100n);
    expect(copied?.ambiguous).toBe(false);
    if (copied?.ambiguous === false) {
      expect(copied.spec.registerAccess).toBe("read-only");
      expect(copied.spec.byteWidth).toBe(8);
      expect(copied.spec.fields.map((f) => f.name)).toEqual(["HI"]);
    }
    // Explicit override on B_OVR at 0x40000200 supersedes inherited defaults.
    const overridden = cat.value.byAddress.get(0x4000_0200n);
    expect(overridden?.ambiguous).toBe(false);
    if (overridden?.ambiguous === false) {
      expect(overridden.spec.registerAccess).toBe("write-only");
      expect(overridden.spec.byteWidth).toBe(4);
      expect(overridden.spec.fields).toEqual([]);
    }

    // Sibling child A.OTHER deriving from B (where B derives from A.SUB) has no cycle and keeps OTHER.R.
    const noCycleSvd = `<device><size>32</size><peripherals>
      <peripheral>
        <name>P</name>
        <baseAddress>0x40000000</baseAddress>
        <registers>
          <cluster derivedFrom="A.SUB"><name>B</name><addressOffset>0x100</addressOffset></cluster>
          <cluster>
            <name>A</name><addressOffset>0x0</addressOffset><access>read-only</access><size>64</size>
            <cluster>
              <name>SUB</name><addressOffset>0x10</addressOffset>
              <register><name>R</name><addressOffset>0x0</addressOffset><fields>
                <field><name>HI</name><bitOffset>40</bitOffset><bitWidth>4</bitWidth></field>
              </fields></register>
            </cluster>
            <cluster derivedFrom="B"><name>OTHER</name><addressOffset>0x40</addressOffset></cluster>
          </cluster>
        </registers>
      </peripheral>
    </peripherals></device>`;
    const noCycleCat = parseSvdBitfieldCatalog({ svdXml: noCycleSvd });
    expect(noCycleCat.ok).toBe(true);
    if (noCycleCat.ok) {
      expect(noCycleCat.value.unresolvedDerivedFrom).toEqual([]);
      const otherR = noCycleCat.value.byAddress.get(0x4000_0040n);
      expect(otherR?.ambiguous).toBe(false);
      if (otherR?.ambiguous === false) {
        expect(otherR.spec.registerAccess).toBe("read-only");
        expect(otherR.spec.byteWidth).toBe(8);
        expect(otherR.spec.fields.map((f) => f.name)).toEqual(["HI"]);
      }
    }

    // Independent property dependencies across A (derivedFrom=B, read-only) -> B (derivedFrom=A.SUB) -> A.SUB (64-bit, R with HI40)
    // must resolve access and bit-width separately without permanently caching null width on A.
    const splitPropsSvd = `<device><size>32</size><peripherals>
      <peripheral>
        <name>P</name>
        <baseAddress>0x40000000</baseAddress>
        <registers>
          <cluster derivedFrom="B">
            <name>A</name>
            <addressOffset>0x0</addressOffset>
            <access>read-only</access>
            <cluster>
              <name>SUB</name>
              <addressOffset>0x20</addressOffset>
              <size>64</size>
              <register>
                <name>R</name>
                <addressOffset>0x0</addressOffset>
                <fields>
                  <field><name>HI40</name><bitOffset>40</bitOffset><bitWidth>4</bitWidth></field>
                </fields>
              </register>
            </cluster>
          </cluster>
          <cluster derivedFrom="A.SUB">
            <name>B</name>
            <addressOffset>0x100</addressOffset>
          </cluster>
        </registers>
      </peripheral>
    </peripherals></device>`;
    const splitPropsCat = parseSvdBitfieldCatalog({ svdXml: splitPropsSvd });
    expect(splitPropsCat.ok).toBe(true);
    if (splitPropsCat.ok) {
      expect(splitPropsCat.value.unresolvedDerivedFrom).toEqual([]);
      for (const addr of [0x4000_0000n, 0x4000_0020n, 0x4000_0100n]) {
        const entry = splitPropsCat.value.byAddress.get(addr);
        expect(entry?.ambiguous).toBe(false);
        if (entry?.ambiguous === false) {
          expect(entry.spec.registerAccess).toBe("read-only");
          expect(entry.spec.byteWidth).toBe(8);
          expect(entry.spec.fields.map((f) => f.name)).toEqual(["HI40"]);
        }
      }
    }
  });
});
