import { describe, expect, it } from "vitest";
import { inspectFirmwareRegisterBitfields } from "./firmwareRegisterBitfieldsParser.js";
import {
  parseSvdBitfieldCatalog,
  parseSvdBitfieldCatalogSteps,
} from "./firmwareSvdBitfields.js";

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
