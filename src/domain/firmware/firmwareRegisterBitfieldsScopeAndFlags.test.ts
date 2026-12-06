import { describe, expect, it } from "vitest";
import { inspectFirmwareRegisterBitfields } from "./firmwareRegisterBitfieldsParser.js";
import {
  parseSvdBitfieldCatalog,
  parseSvdBitfieldCatalogSteps,
} from "./firmwareSvdPeripherals.js";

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

describe("firmwareRegisterBitfields register-form flag clobbers and SVD shared enum scope", () => {
  it("clears condition flags on ARM A32 and Thumb-2 register comparisons before conditional branches", () => {
    // A32: movw r0, #0x1000; movt r0, #0x4002; loop: ldr r1, [r0]; ands r1, r1, #1; cmp r2, r3; beq loop; movw r4, #7; str r4, [r0, #4]
    // Notice `cmp r2, r3` (0xe1520003) has [15:12]=0 (SBZ): it MUST clear st.flags (no false poll) AND keep r0 alive!
    const a32Img = packU32Le([
      0xe301_0000, // movw r0, #0x1000
      0xe344_0002, // movt r0, #0x4002
      0xe590_1000, // loop: ldr r1, [r0]
      0xe211_1001, // ands r1, r1, #1
      0xe152_0003, // cmp r2, r3 (overwrites flags; must NOT kill r0!)
      0x0aff_fffb, // beq loop (branches on cmp r2, r3, NOT MMIO!)
      0xe300_4007, // movw r4, #7
      0xe580_4004, // str r4, [r0, #4] (still sees r0 = 0x40021000!)
    ]);
    const a32Res = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/a32_cmp_clobber.bin",
      artifactSha256: "a".repeat(64),
      artifactSizeBytes: a32Img.length,
      architecture: "arm-a32",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: a32Img,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: null,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(a32Res.ok).toBe(true);
    if (a32Res.ok) {
      expect(a32Res.value.operations.map((op) => op.kind)).toEqual([
        "direct_constant_write",
      ]);
      expect(a32Res.value.anomalies).toEqual([]);
    }

    // Thumb-2 sibling: movw r0, #0x1000; movt r0, #0x4002; loop: ldr r1, [r0]; ands.w r1, r1, #1; cmp.w r2, r3; beq.n loop
    const thumbImg = packU16Le([
      0xf241,
      0x0000, // movw r0, #0x1000
      0xf2c4,
      0x0002, // movt r0, #0x4002
      0x6801, // loop (0x08): ldr r1, [r0]
      0xf011,
      0x0101, // ands.w r1, r1, #1
      0xebb2,
      0x0f03, // cmp.w r2, r3 (32-bit register compare!)
      0xd0f9, // beq.n loop (0x12 + 4 - 14 = 0x08)
    ]);
    const thumbRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/thumb32_cmp_clobber.bin",
      artifactSha256: "b".repeat(64),
      artifactSizeBytes: thumbImg.length,
      architecture: "arm-thumb",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: thumbImg,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: null,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(thumbRes.ok).toBe(true);
    if (thumbRes.ok) {
      expect(thumbRes.value.operations).toEqual([]);
      expect(thumbRes.value.anomalies).toEqual([]);
    }
  });
});

describe("firmwareRegisterBitfields SVD shared derived enum scope", () => {
  it("treats inherited SVD derived enums as ambiguous when an overriding peripheral changes their target while keeping non-overridden aliases unambiguous", () => {
    const svdXml = `<device>
      <peripherals>
        <peripheral>
          <name>P1</name>
          <baseAddress>0x40010000</baseAddress>
          <registers>
            <register>
              <name>S</name>
              <addressOffset>0x00</addressOffset>
              <size>32</size>
              <fields>
                <field>
                  <name>F</name><bitOffset>0</bitOffset><bitWidth>2</bitWidth>
                  <enumeratedValues>
                    <name>E</name>
                    <enumeratedValue><name>MODE_P1</name><value>1</value></enumeratedValue>
                  </enumeratedValues>
                </field>
              </fields>
            </register>
            <register>
              <name>STABLE_SRC</name>
              <addressOffset>0x04</addressOffset>
              <size>32</size>
              <fields>
                <field>
                  <name>F</name><bitOffset>0</bitOffset><bitWidth>2</bitWidth>
                  <enumeratedValues>
                    <name>SE</name>
                    <enumeratedValue><name>SHARED_OK</name><value>1</value></enumeratedValue>
                  </enumeratedValues>
                </field>
              </fields>
            </register>
            <register>
              <name>T</name>
              <addressOffset>0x08</addressOffset>
              <size>32</size>
              <fields>
                <field>
                  <name>F</name><bitOffset>0</bitOffset><bitWidth>2</bitWidth>
                  <enumeratedValues derivedFrom="S.F.E"><name>ALIAS</name></enumeratedValues>
                </field>
                <field>
                  <name>G</name><bitOffset>2</bitOffset><bitWidth>2</bitWidth>
                  <enumeratedValues derivedFrom="STABLE_SRC.F.SE"><name>STABLE_ALIAS</name></enumeratedValues>
                </field>
              </fields>
            </register>
          </registers>
        </peripheral>
        <peripheral derivedFrom="P1">
          <name>P2</name>
          <baseAddress>0x40020000</baseAddress>
          <registers>
            <register>
              <name>S</name>
              <addressOffset>0x00</addressOffset>
              <size>32</size>
              <fields>
                <field>
                  <name>F</name><bitOffset>0</bitOffset><bitWidth>2</bitWidth>
                  <enumeratedValues>
                    <name>E</name>
                    <enumeratedValue><name>MODE_P2</name><value>1</value></enumeratedValue>
                  </enumeratedValues>
                </field>
              </fields>
            </register>
          </registers>
        </peripheral>
        <peripheral>
          <name>P3</name>
          <baseAddress>0x40030000</baseAddress>
          <registers>
            <register>
              <name>U</name>
              <addressOffset>0x00</addressOffset>
              <size>32</size>
              <fields>
                <field>
                  <name>A3</name><bitOffset>0</bitOffset><bitWidth>2</bitWidth>
                  <enumeratedValues derivedFrom="T.F.ALIAS"/>
                </field>
                <field>
                  <name>A1</name><bitOffset>2</bitOffset><bitWidth>2</bitWidth>
                  <enumeratedValues derivedFrom="ALIAS"/>
                </field>
                <field>
                  <name>OK3</name><bitOffset>4</bitOffset><bitWidth>2</bitWidth>
                  <enumeratedValues derivedFrom="T.G.STABLE_ALIAS"/>
                </field>
              </fields>
            </register>
          </registers>
        </peripheral>
      </peripherals>
    </device>`;

    const catRes = parseSvdBitfieldCatalog({ svdXml });
    expect(catRes.ok).toBe(true);
    if (!catRes.ok) return;

    expect(catRes.value.unresolvedDerivedFrom).toEqual(
      expect.arrayContaining(["P3.U.A3->T.F.ALIAS", "P3.U.A1->ALIAS"]),
    );
    expect(catRes.value.unresolvedDerivedFrom).not.toContain(
      "P3.U.OK3->T.G.STABLE_ALIAS",
    );

    const p1T = catRes.value.byAddress.get(0x4001_0008n);
    const p2T = catRes.value.byAddress.get(0x4002_0008n);
    const p3U = catRes.value.byAddress.get(0x4003_0000n);
    expect(
      p1T?.ambiguous === false ? p1T.spec.fields[0]?.enums.write.get(1n) : null,
    ).toBe("MODE_P1");
    expect(
      p2T?.ambiguous === false ? p2T.spec.fields[0]?.enums.write.get(1n) : null,
    ).toBe("MODE_P2");
    expect(
      p3U?.ambiguous === false ? p3U.spec.fields[0]?.enums.write.get(1n) : null,
    ).toBeUndefined();
    expect(
      p3U?.ambiguous === false ? p3U.spec.fields[1]?.enums.write.get(1n) : null,
    ).toBeUndefined();
    expect(
      p3U?.ambiguous === false ? p3U.spec.fields[2]?.enums.write.get(1n) : null,
    ).toBe("SHARED_OK");
  });
});

describe("firmwareRegisterBitfields SVD peripheral defaults ancestor caching", () => {
  it("reuses cached peripheral defaults across deep empty ancestor chains and yields cooperatively", () => {
    const ancestorCount = 2_000;
    const siblingCount = 1_500;
    const parts: string[] = [
      "<device><peripherals>",
      "<peripheral><name>A0</name><baseAddress>0x40000000</baseAddress><size>16</size><access>read-only</access></peripheral>",
    ];
    for (let i = 1; i < ancestorCount; i += 1) {
      parts.push(
        `<peripheral derivedFrom="A${String(i - 1)}"><name>A${String(i)}</name><baseAddress>0x${(0x4000_0000 + i * 0x10).toString(16)}</baseAddress></peripheral>`,
      );
    }
    const tailAncestor = `A${String(ancestorCount - 1)}`;
    for (let s = 0; s < siblingCount; s += 1) {
      const addr = 0x5000_0000 + s * 0x10;
      parts.push(
        `<peripheral derivedFrom="${tailAncestor}"><name>S${String(s)}</name><baseAddress>0x${addr.toString(16)}</baseAddress><registers><register><name>R</name><addressOffset>0x0</addressOffset></register></registers></peripheral>`,
      );
    }
    parts.push("</peripherals></device>");
    const svdXml = parts.join("");

    let yieldedSteps = 0;
    const gen = parseSvdBitfieldCatalogSteps({ svdXml });
    let step = gen.next();
    while (!step.done) {
      yieldedSteps += 1;
      step = gen.next();
    }
    expect(yieldedSteps).toBeGreaterThan(1);
    expect(step.value.ok).toBe(true);
    if (!step.value.ok) return;

    const first = step.value.value.byAddress.get(0x5000_0000n);
    const lastAddr = BigInt(0x5000_0000 + (siblingCount - 1) * 0x10);
    const last = step.value.value.byAddress.get(lastAddr);
    expect(first?.ambiguous).toBe(false);
    expect(last?.ambiguous).toBe(false);
    if (first?.ambiguous === false && last?.ambiguous === false) {
      expect(first.spec.byteWidth).toBe(2);
      expect(first.spec.registerAccess).toBe("read-only");
      expect(last.spec.byteWidth).toBe(2);
      expect(last.spec.registerAccess).toBe("read-only");
    }

    const tight = parseSvdBitfieldCatalog({
      svdXml,
      maxExpandedChars: 120_000,
    });
    expect(tight.ok).toBe(false);
    if (!tight.ok) {
      expect(tight.error.kind).toBe("limit");
    }
  });
});

describe("firmwareRegisterBitfields explicit SVD <size> and inherited enum <usage>", () => {
  it("preserves non-power-of-two <size>24</size> byte lanes, refuses invalid/unsupported <size>, and inherits read-only enum <usage>", () => {
    const svd24 = `<device>
      <size>8</size>
      <peripherals>
        <peripheral>
          <name>EXT24</name>
          <baseAddress>0x20001000</baseAddress>
          <registers>
            <register>
              <name>CTRL24</name>
              <addressOffset>0x0</addressOffset>
              <size>24</size>
              <fields>
                <field>
                  <name>ST</name><bitOffset>16</bitOffset><bitWidth>2</bitWidth>
                  <enumeratedValues>
                    <name>ST_ENUM</name>
                    <usage>read</usage>
                    <enumeratedValue><name>READY</name><value>1</value></enumeratedValue>
                  </enumeratedValues>
                </field>
                <field>
                  <name>CMD</name><bitOffset>18</bitOffset><bitWidth>2</bitWidth>
                  <enumeratedValues derivedFrom="ST.ST_ENUM"/>
                </field>
              </fields>
            </register>
          </registers>
        </peripheral>
      </peripherals>
    </device>`;

    const catRes = parseSvdBitfieldCatalog({ svdXml: svd24 });
    expect(catRes.ok).toBe(true);
    if (!catRes.ok) return;

    const specEntry = catRes.value.byAddress.get(0x2000_1000n);
    expect(specEntry?.ambiguous).toBe(false);
    if (specEntry?.ambiguous === false) {
      expect(specEntry.spec.byteWidth).toBe(3);
      expect(specEntry.spec.fields.map((f) => f.name)).toEqual(["ST", "CMD"]);
      const cmdField = specEntry.spec.fields[1]!;
      expect(cmdField.enums.read.get(1n)).toBe("READY");
      expect(cmdField.enums.write.get(1n)).toBeUndefined();
    }

    // ARM A32 byte write `strb r1, [r0, #2]` to 0x20001002 (outside default MMIO, inside 3-byte SVD register!)
    const img = packU32Le([
      0xe301_0000, // movw r0, #0x1000
      0xe342_0000, // movt r0, #0x2000
      0xe300_1005, // movw r1, #0x05 (ST=1, CMD=1 in byte lane +2)
      0xe5c0_1002, // strb r1, [r0, #2]
    ]);
    const opRes = inspectFirmwareRegisterBitfields({
      artifactPath: "/fw/a32_size24.bin",
      artifactSha256: "c".repeat(64),
      artifactSizeBytes: img.length,
      architecture: "arm-a32",
      baseAddress: 0x0800_0000n,
      scanOffset: 0,
      scanBytes: img,
      literalBytes: Buffer.alloc(0),
      maxScanBytes: 65_536,
      svdCatalog: catRes.value,
      maxOperations: 32,
      maxRepresentationBytes: 262_144,
    });
    expect(opRes.ok).toBe(true);
    if (opRes.ok) {
      expect(opRes.value.operations).toHaveLength(1);
      const op = opRes.value.operations[0]!;
      expect(op.register_name).toBe("CTRL24");
      expect(op.decoded_fields).toEqual([
        expect.objectContaining({ field_name: "ST", enumerated_name: null }),
        expect.objectContaining({ field_name: "CMD", enumerated_name: null }),
      ]);
    }

    // Unsupported <size>128</size> and malformed <size>0</size> are explicitly refused
    const unsupportedRes = parseSvdBitfieldCatalog({
      svdXml: `<device><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers><register><name>R</name><addressOffset>0</addressOffset><size>128</size></register></registers></peripheral></peripherals></device>`,
    });
    expect(unsupportedRes.ok).toBe(false);
    if (!unsupportedRes.ok)
      expect(unsupportedRes.error.kind).toBe("unsupported");

    const malformedRes = parseSvdBitfieldCatalog({
      svdXml: `<device><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers><register><name>R</name><addressOffset>0</addressOffset><size>0</size></register></registers></peripheral></peripherals></device>`,
    });
    expect(malformedRes.ok).toBe(false);
    if (!malformedRes.ok) expect(malformedRes.error.kind).toBe("malformed");
  });
});

describe("firmwareRegisterBitfields SVD <cluster derivedFrom> inheritance and caching", () => {
  it("inherits registers, fields, and access across <cluster derivedFrom> and reports missing cluster targets", () => {
    const clusterSvd = `<device>
      <peripherals>
        <peripheral>
          <name>DMA</name>
          <baseAddress>0x40020000</baseAddress>
          <registers>
            <cluster>
              <name>CH0</name>
              <addressOffset>0x10</addressOffset>
              <access>read-only</access>
              <size>32</size>
              <register>
                <name>CCR</name>
                <addressOffset>0x0</addressOffset>
                <fields>
                  <field><name>EN</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field>
                </fields>
              </register>
            </cluster>
            <cluster derivedFrom="CH0">
              <name>CH1</name>
              <addressOffset>0x20</addressOffset>
            </cluster>
            <cluster derivedFrom="NO_SUCH_CLUSTER">
              <name>CH_BAD</name>
              <addressOffset>0x30</addressOffset>
            </cluster>
          </registers>
        </peripheral>
      </peripherals>
    </device>`;

    const cat = parseSvdBitfieldCatalog({ svdXml: clusterSvd });
    expect(cat.ok).toBe(true);
    if (!cat.ok) return;

    const ch1Ccr = cat.value.byAddress.get(0x4002_0020n);
    expect(ch1Ccr?.ambiguous).toBe(false);
    if (ch1Ccr?.ambiguous === false) {
      expect(ch1Ccr.spec.registerName).toBe("CH1_CCR");
      expect(ch1Ccr.spec.registerAccess).toBe("read-only");
      expect(ch1Ccr.spec.fields.map((f) => f.name)).toEqual(["EN"]);
    }
    expect(cat.value.unresolvedDerivedFrom).toContain(
      "DMA.CH_BAD->NO_SUCH_CLUSTER",
    );

    // 2,000 empty peripheral ancestors + 2,000 sibling clusters referencing a missing target reuse cached misses without quadratic walks
    const ancestors = [
      `<peripheral><name>A0</name><baseAddress>0x40000000</baseAddress></peripheral>`,
    ];
    for (let i = 1; i < 2_000; i += 1) {
      ancestors.push(
        `<peripheral derivedFrom="A${String(i - 1)}"><name>A${String(i)}</name><baseAddress>0x${(0x4000_0000 + i * 0x10).toString(16)}</baseAddress></peripheral>`,
      );
    }
    for (let s = 0; s < 2_000; s += 1) {
      ancestors.push(
        `<peripheral derivedFrom="A1999"><name>S${String(s)}</name><baseAddress>0x${(0x5000_0000 + s * 0x10).toString(16)}</baseAddress><registers><cluster derivedFrom="MISSING"><name>C</name><addressOffset>0x0</addressOffset></cluster></registers></peripheral>`,
      );
    }
    const gen = parseSvdBitfieldCatalogSteps({
      svdXml: `<device><peripherals>${ancestors.join("")}</peripherals></device>`,
    });
    let yields = 0;
    let step = gen.next();
    while (!step.done) {
      yields += 1;
      step = gen.next();
    }
    expect(yields).toBeGreaterThan(0);
    expect(step.value.ok).toBe(true);
    if (step.value.ok) {
      expect(step.value.value.unresolvedDerivedFrom).toHaveLength(2_000);
    }
  });
});

describe("firmwareRegisterBitfields SVD concrete enum reuse and memo accounting", () => {
  it("reuses concrete enum blocks across inherited registers without per-register memo blowup and charges derived memo growth", () => {
    const emptyUnnamed = "<enumeratedValues/>".repeat(2_000);
    const svd = `<device><peripherals><peripheral>
      <name>P</name><baseAddress>0x40000000</baseAddress>
      <registers>
        <register>
          <dim>2000</dim><dimIncrement>4</dimIncrement>
          <name>R[%s]</name><addressOffset>0x0</addressOffset>
          <fields>
            <field>
              <name>S</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth>
              <enumeratedValues><name>E</name><enumeratedValue><name>ON</name><value>1</value></enumeratedValue></enumeratedValues>
            </field>
            <field>
              <name>T</name><bitOffset>1</bitOffset><bitWidth>1</bitWidth>
              ${emptyUnnamed}
              <enumeratedValues derivedFrom="S.E"/>
            </field>
          </fields>
        </register>
      </registers>
    </peripheral></peripherals></device>`;

    const res = parseSvdBitfieldCatalog({ svdXml: svd });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const rLast = res.value.byAddress.get(0x4000_0000n + 1999n * 4n);
      expect(rLast?.ambiguous).toBe(false);
      if (rLast?.ambiguous === false) {
        expect(rLast.spec.fields[1]?.enums.read.get(1n)).toBe("ON");
      }
    }

    // Unresolved local enum across many named blocks + inherited registers stops on max_svd_expanded_chars
    const namedEmpty = Array.from(
      { length: 400 },
      (_, i) =>
        `<enumeratedValues><name>N${String(i)}</name></enumeratedValues>`,
    ).join("");
    const badSvd = `<device><peripherals><peripheral>
      <name>P</name><baseAddress>0x40000000</baseAddress>
      <registers>
        <register>
          <dim>400</dim><dimIncrement>4</dimIncrement>
          <name>R[%s]</name><addressOffset>0x0</addressOffset>
          <fields>
            <field>
              <name>T</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth>
              ${namedEmpty}
              <enumeratedValues derivedFrom="S.MISSING"/>
            </field>
          </fields>
        </register>
      </registers>
    </peripheral></peripherals></device>`;
    const limRes = parseSvdBitfieldCatalog({
      svdXml: badSvd,
      maxExpandedChars: 65_536,
    });
    expect(limRes.ok).toBe(false);
    if (!limRes.ok && limRes.error.kind === "limit") {
      expect(limRes.error.failure.limit.name).toBe("max_svd_expanded_chars");
    }

    // Sibling field with 2,000 nonempty unnamed concrete enum blocks + second field with unresolved derivedFrom across 2,000 registers skips rescanning non-derived fields
    const nonEmptyConcrete =
      "<enumeratedValues><enumeratedValue><name>X</name><value>0</value></enumeratedValue></enumeratedValues>".repeat(
        2_000,
      );
    const siblingSvd = `<device><peripherals><peripheral>
      <name>P</name><baseAddress>0x40000000</baseAddress>
      <registers>
        <register>
          <dim>2000</dim><dimIncrement>4</dimIncrement>
          <name>R[%s]</name><addressOffset>0x0</addressOffset>
          <fields>
            <field><name>CONCRETE</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth>${nonEmptyConcrete}</field>
            <field><name>DERIVED</name><bitOffset>1</bitOffset><bitWidth>1</bitWidth><enumeratedValues derivedFrom="S.MISSING"/></field>
          </fields>
        </register>
      </registers>
    </peripheral></peripherals></device>`;
    const sibRes = parseSvdBitfieldCatalog({ svdXml: siblingSvd });
    expect(sibRes.ok).toBe(true);
    if (sibRes.ok) {
      expect(sibRes.value.unresolvedDerivedFrom).toHaveLength(2_000);
    }
  });
});

describe("firmwareRegisterBitfields shared enum block traits, C1.SUB cluster paths, and alphabetic dimIndex", () => {
  it("reuses shared unnamed enum block traits on access-overridden derived registers, resolves C1.SUB, and expands A-C dimIndex", () => {
    const sharedBlocks =
      "<enumeratedValues><enumeratedValue><name>V</name><value>1</value></enumeratedValue></enumeratedValues>".repeat(
        1_000,
      );
    const derivedAccessRegs = Array.from(
      { length: 200 },
      (_, i) =>
        `<register derivedFrom="BASE"><name>R${String(i)}</name><addressOffset>0x${((i + 1) * 4).toString(16)}</addressOffset><access>read-only</access></register>`,
    ).join("");
    const svd = `<device><peripherals><peripheral>
      <name>P</name><baseAddress>0x40000000</baseAddress>
      <registers>
        <register>
          <name>BASE</name><addressOffset>0x0</addressOffset>
          <fields>
            <field><name>F</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth>${sharedBlocks}</field>
            <field><name>SRC</name><bitOffset>1</bitOffset><bitWidth>1</bitWidth><enumeratedValues><name>E</name><enumeratedValue><name>ON</name><value>1</value></enumeratedValue></enumeratedValues></field>
          </fields>
        </register>
        ${derivedAccessRegs}
        <register>
          <name>OTHER</name><addressOffset>0x1000</addressOffset>
          <fields><field><name>D</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth><enumeratedValues derivedFrom="BASE.SRC.E"/></field></fields>
        </register>
        <register>
          <dim>3</dim><dimIncrement>4</dimIncrement><dimIndex>A-C</dimIndex>
          <name>CH%s</name><addressOffset>0x2000</addressOffset>
          <fields><field><name>EN</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields>
        </register>
        <register derivedFrom="CHB">
          <name>CH_COPY</name><addressOffset>0x2010</addressOffset>
        </register>
        <cluster>
          <dim>2</dim><dimIncrement>0x100</dimIncrement>
          <name>C%s</name><addressOffset>0x3000</addressOffset>
          <cluster>
            <name>SUB</name><addressOffset>0x10</addressOffset>
            <register><name>CFG</name><addressOffset>0x0</addressOffset><fields><field><name>MODE</name><bitOffset>0</bitOffset><bitWidth>2</bitWidth></field></fields></register>
          </cluster>
        </cluster>
        <cluster derivedFrom="C1.SUB">
          <name>SUB_COPY</name><addressOffset>0x3400</addressOffset>
        </cluster>
      </registers>
    </peripheral></peripherals></device>`;

    const cat = parseSvdBitfieldCatalog({ svdXml: svd });
    expect(cat.ok).toBe(true);
    if (!cat.ok) return;
    expect(cat.value.unresolvedDerivedFrom).toEqual([]);

    const chb = cat.value.byAddress.get(0x4000_2004n);
    expect(chb?.ambiguous === false ? chb.spec.registerName : null).toBe("CHB");
    const chCopy = cat.value.byAddress.get(0x4000_2010n);
    expect(
      chCopy?.ambiguous === false
        ? chCopy.spec.fields.map((f) => f.name)
        : null,
    ).toEqual(["EN"]);

    const subCopyCfg = cat.value.byAddress.get(0x4000_3400n);
    expect(subCopyCfg?.ambiguous).toBe(false);
    if (subCopyCfg?.ambiguous === false) {
      expect(subCopyCfg.spec.registerName).toBe("SUB_COPY_CFG");
      expect(subCopyCfg.spec.fields.map((f) => f.name)).toEqual(["MODE"]);
    }

    // Inherited cluster child path (`B` derivesFrom `A`, `C` derivesFrom `B.SUB`) and
    // inherited cluster sibling register (`Q` derivesFrom `P`, `Q.C.DST` derivesFrom `SRC` matching `P.C.SRC`)
    const inhSvd = `<device><peripherals>
      <peripheral>
        <name>P</name><baseAddress>0x40010000</baseAddress>
        <registers>
          <cluster>
            <name>A</name><addressOffset>0x100</addressOffset>
            <cluster>
              <name>SUB</name><addressOffset>0x10</addressOffset>
              <register><name>R</name><addressOffset>0x0</addressOffset><access>read-only</access><fields><field><name>FLG</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields></register>
            </cluster>
          </cluster>
          <cluster derivedFrom="A">
            <name>B</name><addressOffset>0x200</addressOffset>
          </cluster>
          <cluster derivedFrom="B.SUB">
            <name>C_FROM_BSUB</name><addressOffset>0x300</addressOffset>
          </cluster>
          <cluster>
            <name>C</name><addressOffset>0x400</addressOffset>
            <register><name>SRC</name><addressOffset>0x0</addressOffset><fields><field><name>EN</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields></register>
          </cluster>
        </registers>
      </peripheral>
      <peripheral derivedFrom="P">
        <name>Q</name><baseAddress>0x40020000</baseAddress>
        <registers>
          <cluster>
            <name>C</name><addressOffset>0x400</addressOffset>
            <register derivedFrom="SRC"><name>DST</name><addressOffset>0x4</addressOffset></register>
          </cluster>
        </registers>
      </peripheral>
    </peripherals></device>`;
    const inhCat = parseSvdBitfieldCatalog({ svdXml: inhSvd });
    expect(inhCat.ok).toBe(true);
    if (inhCat.ok) {
      expect(inhCat.value.unresolvedDerivedFrom).toEqual([]);
      const cFromBSub = inhCat.value.byAddress.get(0x4001_0300n);
      expect(
        cFromBSub?.ambiguous === false
          ? cFromBSub.spec.fields.map((f) => f.name)
          : null,
      ).toEqual(["FLG"]);
      const qDst = inhCat.value.byAddress.get(0x4002_0404n);
      expect(
        qDst?.ambiguous === false ? qDst.spec.fields.map((f) => f.name) : null,
      ).toEqual(["EN"]);
    }
  });
});

describe("firmwareRegisterBitfields iterative cluster lookup stack and cached child misses", () => {
  it("resolves deep X_i -> X_{i+1}.SUB chains without stack overflow and caches inherited child misses", () => {
    // 1a) X0 -> X1.SUB across 2,500-hop cluster chain X1 -> X2 -> ... -> X2500 (inherited child hit)
    const inhChain: string[] = [
      `<cluster derivedFrom="X1.SUB"><name>X0</name><addressOffset>0x0</addressOffset></cluster>`,
    ];
    for (let i = 1; i < 2_500; i += 1) {
      inhChain.push(
        `<cluster derivedFrom="X${String(i + 1)}"><name>X${String(i)}</name><addressOffset>0x${(i * 4).toString(16)}</addressOffset></cluster>`,
      );
    }
    inhChain.push(
      `<cluster><name>X2500</name><addressOffset>0x10000</addressOffset><cluster><name>SUB</name><addressOffset>0x0</addressOffset><register><name>R</name><addressOffset>0x0</addressOffset><fields><field><name>OK</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields></register></cluster></cluster>`,
    );
    const inhDeepRes = parseSvdBitfieldCatalog({
      svdXml: `<device><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers>${inhChain.join("")}</registers></peripheral></peripherals></device>`,
    });
    expect(inhDeepRes.ok).toBe(true);
    if (inhDeepRes.ok) {
      expect(inhDeepRes.value.unresolvedDerivedFrom).toEqual([]);
      const x0r = inhDeepRes.value.byAddress.get(0x4000_0000n);
      expect(
        x0r?.ambiguous === false ? x0r.spec.fields.map((f) => f.name) : null,
      ).toEqual(["OK"]);
    }

    // 1b) 2,500-deep Y_i -> Y_{i+1}.SUB chain completes without JS stack overflow
    const nestedChain: string[] = [];
    for (let i = 0; i < 2_500; i += 1) {
      nestedChain.push(
        `<cluster derivedFrom="Y${String(i + 1)}.SUB"><name>Y${String(i)}</name><addressOffset>0x${(i * 4).toString(16)}</addressOffset></cluster>`,
      );
    }
    nestedChain.push(
      `<cluster><name>Y2500</name><addressOffset>0x10000</addressOffset><cluster><name>SUB</name><addressOffset>0x0</addressOffset><register><name>R</name><addressOffset>0x0</addressOffset><fields><field><name>OK</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields></register></cluster></cluster>`,
    );
    const nestedRes = parseSvdBitfieldCatalog({
      svdXml: `<device><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers>${nestedChain.join("")}</registers></peripheral></peripherals></device>`,
    });
    expect(nestedRes.ok).toBe(true);
    if (nestedRes.ok) {
      const y2499r = nestedRes.value.byAddress.get(
        0x4000_0000n + BigInt(2_499 * 4),
      );
      expect(
        y2499r?.ambiguous === false
          ? y2499r.spec.fields.map((f) => f.name)
          : null,
      ).toEqual(["OK"]);
      expect(nestedRes.value.unresolvedDerivedFrom).toHaveLength(2_499);
    }

    // 2) 2,000 chained clusters + 2,000 sibling clusters referencing the same missing child reuse cached child misses
    const missClusters = [
      `<cluster><name>M0</name><addressOffset>0x0</addressOffset></cluster>`,
    ];
    for (let i = 1; i < 2_000; i += 1) {
      missClusters.push(
        `<cluster derivedFrom="M${String(i - 1)}"><name>M${String(i)}</name><addressOffset>0x${(i * 4).toString(16)}</addressOffset></cluster>`,
      );
    }
    for (let s = 0; s < 2_000; s += 1) {
      missClusters.push(
        `<cluster derivedFrom="M1999.NO_CHILD"><name>S${String(s)}</name><addressOffset>0x${(0x10000 + s * 4).toString(16)}</addressOffset></cluster>`,
      );
    }
    const missRes = parseSvdBitfieldCatalog({
      svdXml: `<device><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers>${missClusters.join("")}</registers></peripheral></peripherals></device>`,
    });
    expect(missRes.ok).toBe(true);
    if (missRes.ok) {
      expect(missRes.value.unresolvedDerivedFrom).toHaveLength(2_000);
    }

    // 3) Deeply nested long-named clusters charge ancestor path expansion before allocating path strings
    const segName = "C".repeat(500);
    let nestedXml = `<cluster derivedFrom="MISSING"><name>LEAF</name><addressOffset>0</addressOffset></cluster>`;
    for (let d = 500; d >= 1; d -= 1) {
      nestedXml = `<cluster><name>${segName}_${String(d)}</name><addressOffset>0</addressOffset>${nestedXml}</cluster>`;
    }
    const deepPathLim = parseSvdBitfieldCatalog({
      svdXml: `<device><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers>${nestedXml}</registers></peripheral></peripherals></device>`,
      maxExpandedChars: 280_000,
    });
    expect(deepPathLim.ok).toBe(false);
    if (!deepPathLim.ok && deepPathLim.error.kind === "limit") {
      expect(deepPathLim.error.failure.limit.name).toBe(
        "max_svd_expanded_chars",
      );
      expect("required" in deepPathLim.error.failure.limit).toBe(false);
    }

    // 4) 10,000-element peripheral <dim> x 10,000-element register <dim> refuses on max_svd_expanded_chars before allocating 100M register objects
    const crossDimRes = parseSvdBitfieldCatalog({
      svdXml: `<device><peripherals><peripheral><name>P%s</name><dim>10000</dim><dimIncrement>0x10000</dimIncrement><baseAddress>0x40000000</baseAddress><registers><register><name>R%s</name><dim>10000</dim><dimIncrement>4</dimIncrement><addressOffset>0</addressOffset></register></registers></peripheral></peripherals></device>`,
    });
    expect(crossDimRes.ok).toBe(false);
    if (!crossDimRes.ok && crossDimRes.error.kind === "limit") {
      expect(crossDimRes.error.failure.limit.name).toBe(
        "max_svd_expanded_chars",
      );
    }
  });
});

describe("firmwareRegisterBitfields peripheral default rebinding and partial cluster array overrides", () => {
  it("rebinds inherited registers to derived peripheral <access>/<size> defaults and preserves non-overridden cluster <dim> members", () => {
    const svd = `<device>
      <size>32</size><access>read-write</access>
      <peripherals>
        <peripheral>
          <name>P</name><baseAddress>0x40000000</baseAddress><size>8</size><access>read-write</access>
          <registers>
            <register>
              <name>R_DEF</name><addressOffset>0x0</addressOffset>
              <fields>
                <field><name>LO</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field>
                <field><name>HI12</name><bitOffset>12</bitOffset><bitWidth>1</bitWidth></field>
                <field><name>HI24</name><bitOffset>24</bitOffset><bitWidth>1</bitWidth></field>
              </fields>
            </register>
            <register>
              <name>R_EXP</name><addressOffset>0x4</addressOffset><size>32</size><access>read-write</access>
              <fields><field><name>W0</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields>
            </register>
            <cluster>
              <name>BASE_CL</name><addressOffset>0x100</addressOffset>
              <register>
                <name>R%s</name><dim>2</dim><dimIncrement>4</dimIncrement><addressOffset>0x0</addressOffset><size>32</size>
                <fields><field><name>ORIG</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields>
              </register>
              <cluster>
                <name>C%s</name><dim>2</dim><dimIncrement>0x10</dimIncrement><addressOffset>0x20</addressOffset>
                <register><name>SUB</name><addressOffset>0x0</addressOffset><size>32</size><fields><field><name>CSUB</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields></register>
              </cluster>
            </cluster>
            <cluster derivedFrom="BASE_CL">
              <name>OVR_CL</name><addressOffset>0x200</addressOffset>
              <register>
                <name>R0</name><addressOffset>0x8</addressOffset><size>32</size>
                <fields><field><name>OVR_R0</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields>
              </register>
              <cluster>
                <name>C0</name><addressOffset>0x40</addressOffset>
                <register><name>SUB</name><addressOffset>0x0</addressOffset><size>32</size><fields><field><name>OVR_C0</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields></register>
              </cluster>
            </cluster>
          </registers>
        </peripheral>
        <peripheral derivedFrom="P">
          <name>Q</name><baseAddress>0x40010000</baseAddress><size>16</size><access>read-only</access>
        </peripheral>
      </peripherals>
    </device>`;

    const catRes = parseSvdBitfieldCatalog({ svdXml: svd });
    expect(catRes.ok).toBe(true);
    if (!catRes.ok) return;
    const specAt = (addr: bigint) => {
      const e = catRes.value.byAddress.get(addr);
      return e?.ambiguous === false ? e.spec : undefined;
    };

    const pDef = specAt(0x4000_0000n);
    expect(pDef?.byteWidth).toBe(1);
    expect(pDef?.fields.map((f) => f.name)).toEqual(["LO"]);
    expect(pDef?.fields[0]?.access).toBe("read-write");

    const qDef = specAt(0x4001_0000n);
    expect(qDef?.byteWidth).toBe(2);
    expect(qDef?.registerAccess).toBe("read-only");
    expect(qDef?.fields.map((f) => f.name)).toEqual(["LO", "HI12"]);
    expect(qDef?.fields.map((f) => f.access)).toEqual([
      "read-only",
      "read-only",
    ]);

    const qExp = specAt(0x4001_0004n);
    expect(qExp?.byteWidth).toBe(4);
    expect(qExp?.fields[0]?.access).toBe("read-write");

    expect(specAt(0x4000_0204n)?.fields.map((f) => f.name)).toEqual(["ORIG"]);
    expect(specAt(0x4000_0208n)?.fields.map((f) => f.name)).toEqual(["OVR_R0"]);
    expect(specAt(0x4000_0230n)?.fields.map((f) => f.name)).toEqual(["CSUB"]);
    expect(specAt(0x4000_0240n)?.fields.map((f) => f.name)).toEqual(["OVR_C0"]);
  });
});
