import { describe, expect, it } from "vitest";
import type { Devicetree, InspectDevicetreeInput } from "./devicetree.js";
import {
  customHardwareProfileSchema,
  hardwareProfileFromDevicetree,
  lookupCustomPeripheral,
  parseCmsisSvd,
  type CustomHardwareProfile,
  type CustomPeripheralWindow,
} from "./hardwareCustomProfile.js";

const buildProp = (
  name: string,
  options: {
    bytes?: number;
    strings?: string[] | null;
    cells?: number[] | null;
    reg?: { address: string | null; size: string | null }[] | null;
  } = {},
) => ({
  name,
  offset: 0,
  bytes: options.bytes ?? 4,
  hex: "",
  truncated: false,
  derived: {
    confidence: "derived" as const,
    strings: options.strings ?? null,
    cells: options.cells ?? null,
    reg: options.reg ?? null,
  },
});

const sampleDevicetree = (): Devicetree => {
  const _unusedInputCheck: InspectDevicetreeInput | null = null;
  void _unusedInputCheck;
  return {
    artifact: {
      path: "/tmp/bcm2711-rpi-4-b.dtb",
      sha256: "b".repeat(64),
      bytes: 1024,
    },
    header: {
      magic: 0xd00dfeed,
      totalsize: 1024,
      off_dt_struct: 56,
      off_dt_strings: 900,
      off_mem_rsvmap: 40,
      version: 17,
      last_comp_version: 16,
      boot_cpuid_phys: 0,
      size_dt_strings: 124,
      size_dt_struct: 844,
    },
    reservations: [],
    nodes: [
      {
        path: "/",
        parent: null,
        offset: 0,
        properties: [
          buildProp("model", { strings: ["Raspberry Pi 4 Model B"] }),
          buildProp("#address-cells", { cells: [2] }),
          buildProp("#size-cells", { cells: [1] }),
        ],
      },
      {
        path: "/memory@0",
        parent: "/",
        offset: 64,
        properties: [
          buildProp("device_type", { strings: ["memory"] }),
          buildProp("reg", {
            reg: [{ address: "0x0", size: "0x40000000" }],
          }),
        ],
      },
      {
        path: "/soc",
        parent: "/",
        offset: 128,
        properties: [
          buildProp("compatible", { strings: ["simple-bus", "syscon"] }),
          buildProp("#address-cells", { cells: [1] }),
          buildProp("#size-cells", { cells: [1] }),
          // Parent container also exposes a broad reg window; children inside it must remain visible.
          buildProp("reg", {
            reg: [{ address: "0xfe000000", size: "0x01800000" }],
          }),
          buildProp("ranges", {
            bytes: 16,
            cells: [0x7e000000, 0x00000000, 0xfe000000, 0x01800000],
          }),
        ],
      },
      {
        path: "/soc/serial@7e201000",
        parent: "/soc",
        offset: 200,
        properties: [
          buildProp("compatible", { strings: ["arm,pl011", "arm,primecell"] }),
          buildProp("reg", {
            reg: [{ address: "0x7e201000", size: "0x200" }],
          }),
        ],
      },
      {
        path: "/soc/spi@7e204000",
        parent: "/soc",
        offset: 260,
        properties: [
          buildProp("compatible", { strings: ["brcm,bcm2835-spi"] }),
          buildProp("#address-cells", { cells: [1] }),
          buildProp("#size-cells", { cells: [0] }),
          buildProp("reg", {
            reg: [{ address: "0x7e204000", size: "0x200" }],
          }),
        ],
      },
      {
        path: "/soc/spi@7e204000/flash@0",
        parent: "/soc",
        offset: 320,
        properties: [
          buildProp("compatible", { strings: ["jedec,spi-nor"] }),
          buildProp("reg", {
            reg: [{ address: "0x0", size: null }],
          }),
        ],
      },
      {
        path: "/soc/i2c@7e804000",
        parent: "/soc",
        offset: 380,
        properties: [
          buildProp("status", { strings: ["disabled"] }),
          buildProp("reg", {
            reg: [{ address: "0x7e804000", size: "0x1000" }],
          }),
        ],
      },
    ],
    references: [],
    summary: {
      confidence: "derived",
      compatible: ["raspberrypi,4-model-b", "brcm,bcm2711"],
      model: "Raspberry Pi 4 Model B",
      bootargs: null,
      stdout_path: "/soc/serial@7e201000",
      aliases: [{ name: "serial0", path: "/soc/serial@7e201000" }],
    },
    coverage: {
      status: "complete",
      examined_nodes: 7,
      examined_properties: 19,
    },
    limitations: [],
  };
};

describe("Devicetree to CustomHardwareProfile conversion", () => {
  it("translates FDT bus ranges, prefers nested child windows over parent containers, and binds SPI children", () => {
    const dt = sampleDevicetree();
    const fixedNodes = dt.nodes.map((node) =>
      node.path === "/soc/spi@7e204000/flash@0"
        ? { ...node, parent: "/soc/spi@7e204000" }
        : node,
    );
    const parsed = hardwareProfileFromDevicetree({ ...dt, nodes: fixedNodes });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const profile = parsed.value;
    expect(customHardwareProfileSchema.safeParse(profile).success).toBe(true);
    expect(profile.sourceKind).toBe("devicetree");
    expect(profile.sourceSha256).toBe("b".repeat(64));
    expect(profile.model).toBe("Raspberry Pi 4 Model B");

    // /soc/serial@7e201000 (size 0x200) wins over parent /soc (size 0x01800000)
    const pl011 = lookupCustomPeripheral(0xfe201024n, profile);
    expect(pl011?.kind).toBe("matched");
    if (pl011?.kind === "matched") {
      expect(pl011.peripheral).toMatchObject({
        name: "SERIAL@0xfe201000",
        baseAddress: "0xfe201000",
        sizeBytes: 0x200,
      });
    }
    // Address outside child windows still resolves parent /soc container
    const socHit = lookupCustomPeripheral(0xfe000010n, profile);
    expect(socHit?.kind === "matched" ? socHit.peripheral.name : null).toBe(
      "SOC@0xfe000000",
    );
    expect(lookupCustomPeripheral(0x0n, profile)).toBeNull();
    expect(profile.devices).toEqual([
      expect.objectContaining({
        peripheralName: "SPI@0xfe204000",
        kind: "listed_resource",
        name: "jedec,spi-nor",
      }),
    ]);
  });

  it("rejects cyclic parent links and invalid reg strings without hanging or throwing", () => {
    const base = sampleDevicetree();
    const cyclic = hardwareProfileFromDevicetree({
      ...base,
      nodes: [
        base.nodes[0]!,
        {
          path: "/loop",
          parent: "/loop",
          offset: 64,
          properties: [
            buildProp("ranges", { bytes: 0, cells: [] }),
            buildProp("reg", {
              reg: [{ address: "0x1000", size: "0x100" }],
            }),
          ],
        },
      ],
    });
    expect(cyclic.ok).toBe(false);
    if (!cyclic.ok) expect(cyclic.error).toContain("cyclic parent");

    const badReg = hardwareProfileFromDevicetree({
      ...base,
      nodes: [
        base.nodes[0]!,
        {
          path: "/uart@bad",
          parent: "/",
          offset: 64,
          properties: [
            buildProp("reg", {
              reg: [{ address: "not-a-hex-number", size: "0x100" }],
            }),
          ],
        },
      ],
    });
    expect(badReg.ok).toBe(false);
    if (!badReg.ok) expect(badReg.error).toContain("invalid reg");
  });
});

describe("CMSIS-SVD parser", () => {
  it("resolves chained derivedFrom peripherals, nested cluster offsets, and dim register arrays", () => {
    const parsed = parseCmsisSvd(
      `<?xml version="1.0" encoding="utf-8"?>
      <device>
        <name>STM32_CUSTOM</name>
        <peripherals>
          <peripheral>
            <name>TIMA</name>
            <groupName>APB1</groupName>
            <baseAddress>0x40000000</baseAddress>
            <addressBlock><offset>0x0</offset><size>0x400</size><usage>registers</usage></addressBlock>
            <registers>
              <register>
                <name>CR1</name>
                <description>Control register 1</description>
                <addressOffset>0x00</addressOffset>
              </register>
              <register>
                <dim>2</dim>
                <dimIncrement>0x04</dimIncrement>
                <dimIndex>1,2</dimIndex>
                <name>CCR%s</name>
                <description>Capture/compare register</description>
                <addressOffset>0x34</addressOffset>
              </register>
              <cluster>
                <name>CH</name>
                <addressOffset>0x100</addressOffset>
                <register>
                  <name>CFG</name>
                  <description>Channel config</description>
                  <addressOffset>0x00</addressOffset>
                </register>
              </cluster>
            </registers>
          </peripheral>
          <peripheral derivedFrom="TIMA">
            <name>TIMB</name>
            <baseAddress>0x40000400</baseAddress>
          </peripheral>
          <peripheral derivedFrom="TIMB">
            <name>TIMC</name>
            <baseAddress>0x40000800</baseAddress>
          </peripheral>
        </peripherals>
      </device>`,
      { sha256: "c".repeat(64) },
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(customHardwareProfileSchema.safeParse(parsed.value).success).toBe(
      true,
    );
    expect(parsed.value.sourceSha256).toBe("c".repeat(64));

    // Chained derivedFrom (TIMC -> TIMB -> TIMA) preserves registers and cluster offsets
    const cr1Hit = lookupCustomPeripheral(0x40000800n, parsed.value);
    expect(cr1Hit?.kind === "matched" ? cr1Hit.register : null).toEqual({
      mnemonic: "TIMC_CR1",
      name: "TIMC Control register 1",
      offset: 0n,
      sizeBytes: 4,
    });
    const ccr2Hit = lookupCustomPeripheral(0x40000838n, parsed.value);
    expect(ccr2Hit?.kind === "matched" ? ccr2Hit.register : null).toEqual({
      mnemonic: "TIMC_CCR2",
      name: "TIMC Capture/compare register",
      offset: 0x38n,
      sizeBytes: 4,
    });
    // Cluster at 0x100 + register at 0x00 => offset 0x100 (does NOT overwrite CR1 at 0x00)
    const chCfgHit = lookupCustomPeripheral(0x40000900n, parsed.value);
    expect(chCfgHit?.kind === "matched" ? chCfgHit.register : null).toEqual({
      mnemonic: "TIMC_CH_CFG",
      name: "TIMC Channel config",
      offset: 0x100n,
      sizeBytes: 4,
    });
  });

  it("rejects empty, cyclic derivedFrom, or missing-parent SVD documents", () => {
    expect(parseCmsisSvd("   ").ok).toBe(false);
    expect(parseCmsisSvd("<device><name>Empty</name></device>").ok).toBe(false);
    expect(
      parseCmsisSvd(`
        <device><name>Bad</name><peripherals>
          <peripheral derivedFrom="MISSING"><name>P0</name><baseAddress>0x40000000</baseAddress></peripheral>
        </peripherals></device>
      `).ok,
    ).toBe(false);
    expect(
      parseCmsisSvd(`
        <device><name>Cycle</name><peripherals>
          <peripheral derivedFrom="P1"><name>P0</name><baseAddress>0x40000000</baseAddress></peripheral>
          <peripheral derivedFrom="P0"><name>P1</name><baseAddress>0x40000400</baseAddress></peripheral>
        </peripherals></device>
      `).ok,
    ).toBe(false);
  });
});

describe("CMSIS-SVD bounds, derived spans, and overlapping windows", () => {
  it("preserves overridden child register spans when parent lacks addressBlock", () => {
    const parsed = parseCmsisSvd(`
      <device><name>SpanTest</name><peripherals>
        <peripheral>
          <name>TIM_BASE</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <register><name>CR1</name><addressOffset>0x00</addressOffset></register>
          </registers>
        </peripheral>
        <peripheral derivedFrom="TIM_BASE">
          <name>TIM_EXT</name>
          <baseAddress>0x40001000</baseAddress>
          <registers>
            <register><name>CR1</name><addressOffset>0x00</addressOffset></register>
            <register><name>EXT_CFG</name><addressOffset>0x100</addressOffset></register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const extHit = lookupCustomPeripheral(0x40001100n, parsed.value);
    expect(extHit?.kind).toBe("matched");
    if (extHit?.kind === "matched") {
      expect(extHit.peripheral.name).toBe("TIM_EXT");
      expect(extHit.peripheral.sizeBytes).toBe(0x104);
      expect(extHit.register?.mnemonic).toBe("TIM_EXT_EXT_CFG");
    }
  });

  it("bounds nested cluster and register dim expansion without RangeError", () => {
    const bomb = parseCmsisSvd(`
      <device><name>DimBomb</name><peripherals>
        <peripheral>
          <name>BIG</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <cluster>
              <dim>128</dim>
              <dimIncrement>0x1000</dimIncrement>
              <name>BLK%s</name>
              <addressOffset>0x0</addressOffset>
              <register>
                <dim>1024</dim>
                <dimIncrement>0x4</dimIncrement>
                <name>R%s</name>
                <addressOffset>0x0</addressOffset>
              </register>
            </cluster>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(bomb.ok).toBe(false);
    if (!bomb.ok) {
      expect(bomb.error.kind).toBe("limit");
      expect(bomb.error.message).toContain("max_svd_expanded_registers");
    }
  });

  it("reports equal-sized overlapping peripheral windows as ambiguous", () => {
    const parsed = parseCmsisSvd(`
      <device><name>OverlapSoc</name><peripherals>
        <peripheral>
          <name>PINMUX</name>
          <baseAddress>0xfe201000</baseAddress>
          <addressBlock><offset>0x0</offset><size>0x200</size><usage>registers</usage></addressBlock>
        </peripheral>
        <peripheral>
          <name>UART_ALT</name>
          <baseAddress>0xfe201000</baseAddress>
          <addressBlock><offset>0x0</offset><size>0x200</size><usage>registers</usage></addressBlock>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const hit = lookupCustomPeripheral(0xfe201010n, parsed.value);
    expect(hit).toMatchObject({
      kind: "ambiguous",
      baseAddress: "0xfe201000",
    });
    if (hit?.kind === "ambiguous") {
      expect(hit.candidates.map((c) => c.name)).toEqual(["PINMUX", "UART_ALT"]);
    }
  });

  it("preserves declared addressBlock bounds and narrow register widths without spilling into neighbors", () => {
    const parsed = parseCmsisSvd(`
      <device><name>NeighborSoc</name><peripherals>
        <peripheral>
          <name>P_NARROW</name>
          <baseAddress>0x40000000</baseAddress>
          <addressBlock><offset>0x0</offset><size>0x100</size><usage>registers</usage></addressBlock>
          <registers>
            <register>
              <name>TAIL16</name>
              <size>16</size>
              <addressOffset>0xfe</addressOffset>
            </register>
          </registers>
        </peripheral>
        <peripheral>
          <name>P_NEIGHBOR</name>
          <baseAddress>0x40000100</baseAddress>
          <addressBlock><offset>0x0</offset><size>0x200</size><usage>registers</usage></addressBlock>
          <registers>
            <register><name>CTRL</name><addressOffset>0x00</addressOffset></register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const neighborHit = lookupCustomPeripheral(0x40000100n, parsed.value);
    expect(neighborHit?.kind).toBe("matched");
    if (neighborHit?.kind === "matched") {
      expect(neighborHit.peripheral.name).toBe("P_NEIGHBOR");
      expect(neighborHit.register?.mnemonic).toBe("P_NEIGHBOR_CTRL");
    }
  });
});

describe("CMSIS-SVD XML comments and iterative traversal", () => {
  it("ignores commented-out peripherals and registers when parsing XML", () => {
    const parsed = parseCmsisSvd(`
      <device><name>CommentedSvd</name><peripherals>
        <!--
        <peripheral>
          <name>UART0</name>
          <baseAddress>0x40009000</baseAddress>
          <registers>
            <register><name>OLD_DR</name><addressOffset>0x00</addressOffset></register>
          </registers>
        </peripheral>
        -->
        <peripheral>
          <name>UART0</name>
          <baseAddress>0x40001000</baseAddress>
          <registers>
            <!-- <register><name>GHOST</name><addressOffset>0x04</addressOffset></register> -->
            <register><name>DR</name><addressOffset>0x00</addressOffset></register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.peripherals).toHaveLength(1);
    expect(parsed.value.peripherals[0]?.baseAddress).toBe("0x40001000");
    expect(
      parsed.value.peripherals[0]?.registers.map((r) => r.mnemonic),
    ).toEqual(["UART0_DR"]);
  });

  it("resolves long acyclic derivedFrom chains iteratively and bounds deep cluster nesting without stack overflow", () => {
    const chainLength = 2500;
    const periphs: string[] = [
      `<peripheral><name>P0</name><baseAddress>0x40000000</baseAddress><registers><register><name>SR</name><addressOffset>0x00</addressOffset></register></registers></peripheral>`,
    ];
    for (let i = 1; i < chainLength; i += 1) {
      const addr = (0x40000000 + i * 0x100).toString(16);
      periphs.push(
        `<peripheral derivedFrom="P${i - 1}"><name>P${i}</name><baseAddress>0x${addr}</baseAddress></peripheral>`,
      );
    }
    const longChain = parseCmsisSvd(
      `<device><name>DeepChain</name><peripherals>${periphs.join("")}</peripherals></device>`,
    );
    expect(longChain.ok).toBe(true);
    if (longChain.ok) {
      expect(longChain.value.peripherals).toHaveLength(chainLength);
      expect(
        longChain.value.peripherals[chainLength - 1]?.registers[0]?.mnemonic,
      ).toBe(`P${chainLength - 1}_SR`);
    }

    let nestedCluster = `<register><name>LEAF</name><addressOffset>0x0</addressOffset></register>`;
    for (let d = 0; d < 80; d += 1) {
      nestedCluster = `<cluster><name>C${d}</name><addressOffset>0x0</addressOffset>${nestedCluster}</cluster>`;
    }
    const deepClusters = parseCmsisSvd(
      `<device><name>DeepClusters</name><peripherals><peripheral><name>P0</name><baseAddress>0x40000000</baseAddress><registers>${nestedCluster}</registers></peripheral></peripherals></device>`,
    );
    expect(deepClusters.ok).toBe(false);
    if (!deepClusters.ok) {
      expect(deepClusters.error.message).toContain(
        "cluster nesting exceeds maximum depth",
      );
    }
  });

  it("handles regex metacharacters in SVD peripheral names literally without backtracking or throwing", () => {
    const longSuffix = `${"a".repeat(256)}!`;
    const parsed = parseCmsisSvd(`
      <device><name>LiteralPrefixSvd</name><peripherals>
        <peripheral>
          <name>(a+)+</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <register>
              <name>${longSuffix}</name>
              <description>(a+)+ ${longSuffix}</description>
              <addressOffset>0x00</addressOffset>
            </register>
          </registers>
        </peripheral>
        <peripheral derivedFrom="(a+)+">
          <name>A[</name>
          <baseAddress>0x40001000</baseAddress>
        </peripheral>
        <peripheral derivedFrom="A[">
          <name>B$</name>
          <baseAddress>0x40002000</baseAddress>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.peripherals).toHaveLength(3);
    expect(parsed.value.peripherals[1]?.registers[0]).toEqual({
      offset: 0n,
      mnemonic: `A[_${longSuffix}`,
      name: `A[ ${longSuffix}`,
      sizeBytes: 4,
    });
    expect(parsed.value.peripherals[2]?.registers[0]).toEqual({
      offset: 0n,
      mnemonic: `B$_${longSuffix}`,
      name: `B$ ${longSuffix}`,
      sizeBytes: 4,
    });
  });

  it("expands top-level peripheral dim arrays under the expansion budgets and resolves derived peripherals", () => {
    const parsed = parseCmsisSvd(`
      <device><name>PeriphArraySvd</name><peripherals>
        <peripheral>
          <dim>2</dim>
          <dimIncrement>0x400</dimIncrement>
          <dimIndex>A-B</dimIndex>
          <name>GPIO%s</name>
          <baseAddress>0x40020000</baseAddress>
          <addressBlock><offset>0x0</offset><size>0x400</size></addressBlock>
          <registers>
            <register><name>ODR</name><addressOffset>0x14</addressOffset></register>
          </registers>
        </peripheral>
        <peripheral derivedFrom="GPIO%s">
          <name>GPIOC</name>
          <baseAddress>0x40020800</baseAddress>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(
      parsed.value.peripherals.map((item) => ({
        name: item.name,
        base: item.baseAddress,
        reg: item.registers[0]?.mnemonic,
      })),
    ).toEqual([
      { name: "GPIOA", base: "0x40020000", reg: "GPIOA_ODR" },
      { name: "GPIOB", base: "0x40020400", reg: "GPIOB_ODR" },
      { name: "GPIOC", base: "0x40020800", reg: "GPIOC_ODR" },
    ]);
  });

  it("bounds expanded SVD description character growth before allocating repeated strings", () => {
    const bigDesc = "x".repeat(65536);
    const parsed = parseCmsisSvd(`
      <device><name>TextBomb</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <cluster>
              <dim>32</dim>
              <dimIncrement>0x1000</dimIncrement>
              <name>CH%s</name>
              <addressOffset>0x0</addressOffset>
              <register>
                <dim>256</dim>
                <dimIncrement>0x4</dimIncrement>
                <name>REG%s</name>
                <description>${bigDesc}</description>
                <addressOffset>0x0</addressOffset>
              </register>
            </cluster>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.kind).toBe("limit");
      expect(parsed.error.message).toContain("max_svd_expanded_chars");
    }
  });

  it("inherits register and cluster derivedFrom bit-widths without spilling into neighboring peripherals", () => {
    const parsed = parseCmsisSvd(`
      <device><name>RegDerivedSvd</name><size>32</size><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x1000</baseAddress>
          <registers>
            <register><name>R0</name><addressOffset>0x0</addressOffset><size>8</size></register>
            <register derivedFrom="R0"><name>R1</name><addressOffset>0x1</addressOffset></register>
          </registers>
        </peripheral>
        <peripheral>
          <name>P1</name>
          <baseAddress>0x1002</baseAddress>
          <registers>
            <cluster><name>C0</name><addressOffset>0x0</addressOffset><size>8</size>
              <register><name>B0</name><addressOffset>0x0</addressOffset></register>
            </cluster>
            <cluster derivedFrom="C0"><name>C1</name><addressOffset>0x1</addressOffset></cluster>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.peripherals[0]?.sizeBytes).toBe(2);
    expect(parsed.value.peripherals[1]?.sizeBytes).toBe(2);
    const p1Hit = lookupCustomPeripheral(0x1002n, parsed.value);
    expect(p1Hit?.kind).toBe("matched");
    if (p1Hit?.kind === "matched") {
      expect(p1Hit.peripheral.name).toBe("P1");
      expect(p1Hit.register?.mnemonic).toBe("P1_C0_B0");
    }
    const c1Hit = lookupCustomPeripheral(0x1003n, parsed.value);
    expect(c1Hit?.kind === "matched" ? c1Hit.register?.mnemonic : null).toBe(
      "P1_C1_B0",
    );

    const missingDerived = parseCmsisSvd(`
      <device><name>BadRegDerived</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x1000</baseAddress>
          <registers>
            <register derivedFrom="NO_SUCH_REG"><name>R1</name><addressOffset>0x0</addressOffset></register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(missingDerived.ok).toBe(false);
  });

  it("preserves non-zero and disjoint SVD addressBlock intervals without matching gaps", () => {
    const parsed = parseCmsisSvd(`
      <device><name>DisjointSvd</name><peripherals>
        <peripheral>
          <name>SPARSE_CTRL</name>
          <baseAddress>0x9000000</baseAddress>
          <addressBlock><offset>0x100</offset><size>0x100</size><usage>registers</usage></addressBlock>
          <addressBlock><offset>0x200</offset><size>0x200</size><usage>reserved</usage></addressBlock>
          <addressBlock><offset>0x400</offset><size>0x100</size><usage>registers</usage></addressBlock>
          <registers>
            <register><name>CFG</name><addressOffset>0x104</addressOffset></register>
            <register><name>STAT</name><addressOffset>0x400</addressOffset></register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    // Undeclared prefix 0x000..0x0ff and reserved hole 0x200..0x3ff do not match
    expect(lookupCustomPeripheral(0x9000050n, parsed.value)).toBeNull();
    expect(lookupCustomPeripheral(0x9000250n, parsed.value)).toBeNull();
    const hitA = lookupCustomPeripheral(0x9000104n, parsed.value);
    const hitB = lookupCustomPeripheral(0x9000400n, parsed.value);
    expect(hitA?.kind === "matched" ? hitA.register?.mnemonic : null).toBe(
      "SPARSE_CTRL_CFG",
    );
    expect(hitB?.kind === "matched" ? hitB.register?.mnemonic : null).toBe(
      "SPARSE_CTRL_STAT",
    );
  });

  it("rejects large peripheral dim template arrays before expanding lookup keys", () => {
    const periphs = Array.from(
      { length: 256 },
      (_, idx) =>
        `<peripheral><dim>1024</dim><dimIncrement>0x100</dimIncrement><name>P${idx}_%s</name><baseAddress>0x${(0x40000000 + idx * 0x100000).toString(16)}</baseAddress><registers/></peripheral>`,
    ).join("");
    const parsed = parseCmsisSvd(
      `<device><name>KeyBomb</name><peripherals>${periphs}</peripherals></device>`,
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.kind).toBe("limit");
      expect(parsed.error.message).toContain("max_svd_expansion_steps");
    }
  });

  it("charges substituted dimIndex placeholder lengths before formatting register, peripheral, or lookup names", () => {
    const bigToken = "A".repeat(64 * 1024);
    const manyPlaceholders = `R_${"%s".repeat(512)}`;

    const regBomb = parseCmsisSvd(
      `<device><name>DimNameBomb</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <register>
              <dim>2</dim>
              <dimIncrement>0x4</dimIncrement>
              <dimIndex>${bigToken},1</dimIndex>
              <name>${manyPlaceholders}</name>
              <addressOffset>0x0</addressOffset>
            </register>
          </registers>
        </peripheral>
      </peripherals></device>`,
    );
    expect(regBomb.ok).toBe(false);
    if (!regBomb.ok) {
      expect(regBomb.error.kind).toBe("limit");
      expect(regBomb.error.message).toContain("max_svd_expanded_chars");
    }

    const lookupBomb = parseCmsisSvd(
      `<device><name>LookupNameBomb</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <register derivedFrom="R_TARGET"><name>CHILD</name><addressOffset>0x0</addressOffset></register>
            <register>
              <dim>2</dim>
              <dimIncrement>0x4</dimIncrement>
              <dimIndex>${bigToken},1</dimIndex>
              <name>${manyPlaceholders}</name>
              <addressOffset>0x10</addressOffset>
            </register>
          </registers>
        </peripheral>
      </peripherals></device>`,
    );
    expect(lookupBomb.ok).toBe(false);
    if (!lookupBomb.ok) {
      expect(lookupBomb.error.kind).toBe("limit");
      expect(lookupBomb.error.message).toContain("max_svd_expanded_chars");
    }

    const periphBomb = parseCmsisSvd(
      `<device><name>PeriphNameBomb</name><peripherals>
        <peripheral>
          <dim>2</dim>
          <dimIncrement>0x1000</dimIncrement>
          <dimIndex>${bigToken},1</dimIndex>
          <name>${manyPlaceholders}</name>
          <baseAddress>0x40000000</baseAddress>
          <registers/>
        </peripheral>
      </peripherals></device>`,
    );
    expect(periphBomb.ok).toBe(false);
    if (!periphBomb.ok) {
      expect(periphBomb.error.kind).toBe("limit");
      expect(periphBomb.error.message).toContain("max_svd_expanded_chars");
    }
  });

  it("treats $-patterns in SVD dimIndex tokens literally without suffix expansion", () => {
    const parsed = parseCmsisSvd(`
      <device><name>DollarDim</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <register>
              <dim>2</dim>
              <dimIncrement>0x4</dimIncrement>
              <dimIndex>$',$$</dimIndex>
              <name>REG_%s_SUFFIX</name>
              <addressOffset>0x0</addressOffset>
            </register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(
      parsed.value.peripherals[0]?.registers.map((r) => r.mnemonic),
    ).toEqual(["P0_REG_$'_SUFFIX", "P0_REG_$$_SUFFIX"]);
  });

  it("carries the resolved peripheral scope across multi-hop register derivedFrom chains", () => {
    const parsed = parseCmsisSvd(`
      <device><name>CrossScopeDerived</name><size>32</size><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <register><name>R0</name><addressOffset>0x0</addressOffset><size>8</size><description>P0 byte template</description></register>
            <register derivedFrom="R0"><name>R1</name><addressOffset>0x1</addressOffset></register>
          </registers>
        </peripheral>
        <peripheral>
          <name>P1</name>
          <baseAddress>0x40001000</baseAddress>
          <registers>
            <register><name>R0</name><addressOffset>0x0</addressOffset><size>32</size><description>P1 wide decoy</description></register>
            <register derivedFrom="P0.R1"><name>R2</name><addressOffset>0x4</addressOffset></register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const p1 = parsed.value.peripherals.find((p) => p.name === "P1");
    expect(p1?.sizeBytes).toBe(5);
    const r2 = p1?.registers.find((r) => r.mnemonic === "P1_R2");
    expect(r2?.name).toBe("P1 P0 byte template");
  });

  it("rejects oversized or byte-mismatched Devicetree ranges cell widths without stalling", () => {
    const dt = sampleDevicetree();
    const oversizedCells = new Array<number>(1027).fill(1);
    const badBusNodes = dt.nodes.map((node) =>
      node.path === "/soc"
        ? {
            ...node,
            properties: [
              buildProp("compatible", { strings: ["simple-bus"] }),
              buildProp("#address-cells", { cells: [1024] }),
              buildProp("#size-cells", { cells: [1] }),
              buildProp("ranges", {
                bytes: oversizedCells.length * 4,
                cells: oversizedCells,
              }),
            ],
          }
        : node,
    );
    const oversizedResult = hardwareProfileFromDevicetree({
      ...dt,
      nodes: badBusNodes,
      coverage: {
        ...dt.coverage,
        examined_nodes: badBusNodes.length,
      },
    });
    expect(oversizedResult.ok).toBe(true);
    if (oversizedResult.ok) {
      expect(
        oversizedResult.value.limitations.some((line) =>
          line.includes("ranges at /soc has unsupported cell widths."),
        ),
      ).toBe(true);
    }

    const mismatchedNodes = dt.nodes.map((node) =>
      node.path === "/soc"
        ? {
            ...node,
            properties: [
              buildProp("compatible", { strings: ["simple-bus"] }),
              buildProp("#address-cells", { cells: [1] }),
              buildProp("#size-cells", { cells: [1] }),
              buildProp("ranges", {
                bytes: 32,
                cells: [0x7e000000, 0x0, 0xfe000000, 0x01800000],
              }),
            ],
          }
        : node,
    );
    const mismatchedResult = hardwareProfileFromDevicetree({
      ...dt,
      nodes: mismatchedNodes,
      coverage: {
        ...dt.coverage,
        examined_nodes: mismatchedNodes.length,
      },
    });
    expect(mismatchedResult.ok).toBe(true);
    if (mismatchedResult.ok) {
      expect(
        mismatchedResult.value.limitations.some((line) =>
          line.includes("ranges at /soc has mismatched cell and byte counts."),
        ),
      ).toBe(true);
    }
  });

  it("rejects repeated inherited addressBlock expansions before scanning millions of intervals", () => {
    const blocks = Array.from(
      { length: 2048 },
      (_, idx) =>
        `<addressBlock><offset>0x${(idx * 4).toString(16)}</offset><size>0x4</size></addressBlock>`,
    ).join("");
    const derived = Array.from(
      { length: 40 },
      (_, idx) =>
        `<peripheral derivedFrom="BASE"><dim>4</dim><dimIncrement>0x10000</dimIncrement><name>D${idx}_%s</name><baseAddress>0x${(0x40000000 + idx * 0x100000).toString(16)}</baseAddress></peripheral>`,
    ).join("");
    const parsed = parseCmsisSvd(
      `<device><name>BlockFanout</name><peripherals>
        <peripheral><name>BASE</name><baseAddress>0x30000000</baseAddress>${blocks}<registers/></peripheral>
        ${derived}
      </peripherals></device>`,
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.kind).toBe("limit");
      expect(parsed.error.message).toContain("max_svd_expansion_steps");
    }
  });

  it("indexes SVD sibling containers once so 20,000 derivedFrom registers resolve linearly without quadratic scans", () => {
    const derivedFromFirst = Array.from(
      { length: 19_999 },
      (_, idx) =>
        `<register derivedFrom="R0"><name>R${idx + 1}</name><addressOffset>0x${((idx + 1) * 4).toString(16)}</addressOffset></register>`,
    ).join("");
    const startFirst = performance.now();
    const firstResult = parseCmsisSvd(
      `<device><name>DenseDerivedFirst</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <register><name>R0</name><addressOffset>0x0</addressOffset><size>16</size><description>Shared halfword</description></register>
            ${derivedFromFirst}
          </registers>
        </peripheral>
      </peripherals></device>`,
    );
    const elapsedFirstMs = performance.now() - startFirst;
    expect(firstResult.ok).toBe(true);
    expect(elapsedFirstMs).toBeLessThan(3_000);
    if (firstResult.ok) {
      expect(firstResult.value.peripherals[0]?.registers).toHaveLength(20_000);
      expect(firstResult.value.peripherals[0]?.registers[19_999]).toEqual({
        offset: BigInt(19_999 * 4),
        mnemonic: "P0_R19999",
        name: "P0 Shared halfword",
        sizeBytes: 2,
      });
    }

    const derivedFromTail = Array.from(
      { length: 9_999 },
      (_, idx) =>
        `<register derivedFrom="R_TAIL"><name>H${idx}</name><addressOffset>0x${(idx * 4).toString(16)}</addressOffset></register>`,
    ).join("");
    const tailResult = parseCmsisSvd(
      `<device><name>DenseDerivedTail</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x50000000</baseAddress>
          <registers>
            ${derivedFromTail}
            <register><name>R_TAIL</name><addressOffset>0x20000</addressOffset><size>8</size><description>Tail byte</description></register>
          </registers>
        </peripheral>
        <peripheral>
          <name>P1</name>
          <baseAddress>0x50100000</baseAddress>
          <registers>
            <register derivedFrom="P0.R_TAIL"><name>MIRROR</name><addressOffset>0x0</addressOffset></register>
          </registers>
        </peripheral>
      </peripherals></device>`,
    );
    expect(tailResult.ok).toBe(true);
    if (tailResult.ok) {
      expect(tailResult.value.peripherals[0]?.registers).toHaveLength(10_000);
      expect(tailResult.value.peripherals[1]?.sizeBytes).toBe(1);
    }
  });

  it("indexes large registerless SVD peripheral tables and wide sibling Devicetree buses without quadratic rescans", () => {
    const manyPeripheralsXml = Array.from({ length: 4_000 }, (_, idx) =>
      idx === 0
        ? `<peripheral><name>P0</name><baseAddress>0x40000000</baseAddress><addressBlock><offset>0</offset><size>0x100</size><usage>registers</usage></addressBlock></peripheral>`
        : `<peripheral derivedFrom="P${idx - 1}"><name>P${idx}</name><baseAddress>0x${(0x40000000 + idx * 0x100).toString(16)}</baseAddress></peripheral>`,
    ).join("");
    const svdRes = parseCmsisSvd(
      `<device><name>WideSvd</name><peripherals>${manyPeripheralsXml}</peripherals></device>`,
    );
    expect(svdRes.ok).toBe(true);
    if (svdRes.ok) {
      expect(svdRes.value.peripherals).toHaveLength(4_000);
      expect(svdRes.value.peripherals[3_999]?.name).toBe("P3999");
      expect(svdRes.value.peripherals[3_999]?.sizeBytes).toBe(0x100);
    }

    const baseDt = sampleDevicetree();
    const parentProps = [
      buildProp("#address-cells", { cells: [1] }),
      buildProp("#size-cells", { cells: [1] }),
      buildProp("ranges", { bytes: 0, cells: [] }),
      ...Array.from({ length: 2_000 }, (_, idx) =>
        buildProp(`vendor,prop-${idx}`, { cells: [idx] }),
      ),
    ];
    const siblingBuses = Array.from({ length: 2_000 }, (_, idx) => ({
      path: `/soc/bus@${idx.toString(16)}`,
      parent: "/soc",
      offset: 256 + idx * 32,
      properties: [
        buildProp("#address-cells", { cells: [1] }),
        buildProp("#size-cells", { cells: [1] }),
        buildProp("ranges", {
          bytes: 12,
          cells: [0, 0x50000000 + idx * 0x1000, 0x1000],
        }),
      ],
    }));
    const leafNode = {
      path: "/soc/bus@7cf/timer@0",
      parent: "/soc/bus@7cf",
      offset: 90_000,
      properties: [
        buildProp("compatible", { strings: ["vendor,timer"] }),
        buildProp("reg", { reg: [{ address: "0x0", size: "0x100" }] }),
      ],
    };
    const wideNodes = [
      {
        path: "/",
        parent: null,
        offset: 0,
        properties: [
          buildProp("#address-cells", { cells: [1] }),
          buildProp("#size-cells", { cells: [1] }),
        ],
      },
      { path: "/soc", parent: "/", offset: 64, properties: parentProps },
      ...siblingBuses,
      leafNode,
    ];
    const dtRes = hardwareProfileFromDevicetree({
      ...baseDt,
      nodes: wideNodes,
      coverage: {
        ...baseDt.coverage,
        examined_nodes: wideNodes.length,
      },
    });
    expect(dtRes.ok).toBe(true);
    if (dtRes.ok) {
      expect(dtRes.value.peripherals).toHaveLength(1);
      expect(dtRes.value.peripherals[0]?.baseAddress).toBe(
        `0x${(0x50000000 + 0x7cf * 0x1000).toString(16)}`,
      );
    }
  });

  it("prunes malformed SVD children once and bounds nested dim clusters containing empty registers", () => {
    const emptyRegs = "<register/>".repeat(20_000);
    const start = performance.now();
    const res = parseCmsisSvd(`
      <device><name>EmptyRegBomb</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <cluster>
              <dim>60</dim>
              <dimIncrement>0x10000</dimIncrement>
              <name>OUTER%s</name>
              <addressOffset>0x0</addressOffset>
              <cluster>
                <dim>1024</dim>
                <dimIncrement>0x10</dimIncrement>
                <name>INNER%s</name>
                <addressOffset>0x0</addressOffset>
                ${emptyRegs}
              </cluster>
            </cluster>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.kind).toBe("limit");
      expect(res.error.message).toContain("max_svd_expansion_steps");
    }
  });

  it("indexes large custom peripheral profiles so 10,000 lookups complete without quadratic scans", () => {
    const disjointWindows = Array.from({ length: 20_000 }, (_, idx) => {
      const base = 0x4000_0000n + BigInt(idx) * 0x400n;
      return {
        name: `P${idx}`,
        controllerId: `P${idx}`,
        baseAddress: `0x${base.toString(16)}`,
        baseAddressValue: base,
        sizeBytes: 0x400,
        bus: null,
        compatible: [],
        status: "okay",
        registers: [],
      };
    });
    const disjointProfile = {
      id: "large-disjoint",
      sourceKind: "cmsis_svd" as const,
      sourceSha256: null,
      model: "large-disjoint",
      memory: [],
      peripherals: disjointWindows,
      devices: [],
      limitations: [],
    };
    const t0 = performance.now();
    for (let i = 0; i < 10_000; i += 1) {
      const target = 0x4000_0000n + BigInt((i * 2) % 20_000) * 0x400n + 0x10n;
      const hit = lookupCustomPeripheral(target, disjointProfile);
      expect(hit?.kind).toBe("matched");
    }
    expect(performance.now() - t0).toBeLessThan(1_000);

    const overlapWindows = Array.from({ length: 10_000 }, (_, idx) => ({
      name: `OV${idx}`,
      controllerId: `OV${idx}`,
      baseAddress: "0x50000000",
      baseAddressValue: 0x5000_0000n,
      sizeBytes: 0x1000,
      bus: null,
      compatible: [],
      status: "okay",
      registers: [],
    }));
    const overlapProfile = {
      id: "large-overlap",
      sourceKind: "cmsis_svd" as const,
      sourceSha256: null,
      model: "large-overlap",
      memory: [],
      peripherals: overlapWindows,
      devices: [],
      limitations: [],
    };
    const t1 = performance.now();
    for (let i = 0; i < 10_000; i += 1) {
      const hit = lookupCustomPeripheral(
        0x5000_0000n + BigInt((i * 4) & 0xffc),
        overlapProfile,
      );
      expect(hit?.kind).toBe("ambiguous");
    }
    expect(performance.now() - t1).toBeLessThan(1_000);
  });

  it("preserves inherited registers when a derived peripheral overrides a subset of registers", () => {
    const parsed = parseCmsisSvd(`
      <device><name>PartialOverrideSvd</name><peripherals>
        <peripheral>
          <name>BASE</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <register><name>R0</name><addressOffset>0x00</addressOffset><description>Base R0</description></register>
            <register><name>R1</name><addressOffset>0x10</addressOffset><description>Base R1</description></register>
          </registers>
        </peripheral>
        <peripheral derivedFrom="BASE">
          <name>CHILD</name>
          <baseAddress>0x40001000</baseAddress>
          <registers>
            <register><name>R0</name><addressOffset>0x00</addressOffset><description>Child R0</description></register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const child = parsed.value.peripherals.find((p) => p.name === "CHILD");
    expect(child?.sizeBytes).toBe(0x14);
    const hitR0 = lookupCustomPeripheral(0x4000_1000n, parsed.value);
    const hitR1 = lookupCustomPeripheral(0x4000_1010n, parsed.value);
    expect(hitR0?.kind === "matched" ? hitR0.register : null).toEqual({
      offset: 0n,
      mnemonic: "CHILD_R0",
      name: "CHILD Child R0",
      sizeBytes: 4,
    });
    expect(hitR1?.kind === "matched" ? hitR1.register : null).toEqual({
      offset: 0x10n,
      mnemonic: "CHILD_R1",
      name: "CHILD Base R1",
      sizeBytes: 4,
    });
  });

  it("inherits register array dim specs from a template derivedFrom while keeping instance derivedFrom scalar", () => {
    const parsed = parseCmsisSvd(`
      <device><name>DerivedDimSvd</name><size>32</size><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <register>
              <dim>2</dim>
              <dimIncrement>0x4</dimIncrement>
              <dimIndex>A,B</dimIndex>
              <name>BASE%s</name>
              <size>16</size>
              <addressOffset>0x00</addressOffset>
            </register>
            <register derivedFrom="BASE%s">
              <name>OTHER%s</name>
              <addressOffset>0x20</addressOffset>
            </register>
            <register derivedFrom="BASEA">
              <name>SINGLE</name>
              <addressOffset>0x30</addressOffset>
            </register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const p0 = parsed.value.peripherals[0];
    expect(p0?.sizeBytes).toBe(0x32);
    expect(p0?.registers.map((r) => [r.mnemonic, r.offset])).toEqual([
      ["P0_BASEA", 0x0n],
      ["P0_BASEB", 0x4n],
      ["P0_OTHERA", 0x20n],
      ["P0_OTHERB", 0x24n],
      ["P0_SINGLE", 0x30n],
    ]);
  });

  it("caches leading-zero SVD numeric fields across nested cluster instances", () => {
    const paddedOffset = `0x${"0".repeat(1_048_576)}4`;
    const start = performance.now();
    const parsed = parseCmsisSvd(`
      <device><name>PaddedNumericSvd</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <cluster>
              <dim>8</dim>
              <dimIncrement>0x10000</dimIncrement>
              <name>OUTER%s</name>
              <addressOffset>0x0</addressOffset>
              <cluster>
                <dim>1024</dim>
                <dimIncrement>0x10</dimIncrement>
                <name>INNER%s</name>
                <addressOffset>0x0</addressOffset>
                <register>
                  <name>R0</name>
                  <addressOffset>${paddedOffset}</addressOffset>
                </register>
              </cluster>
            </cluster>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.peripherals[0]?.registers).toHaveLength(8_192);
    const hit = lookupCustomPeripheral(0x4000_0004n, parsed.value);
    expect(hit?.kind === "matched" ? hit.register?.mnemonic : null).toBe(
      "P0_OUTER0_INNER0_R0",
    );
  });

  it("preserves the 16 MiB custom SVD expanded-text allowance above the 1 MiB MMIO default", () => {
    const desc1KiB = "D".repeat(1024);
    const parsed = parseCmsisSvd(`
      <device><name>LargeDescArraySvd</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <register>
              <dim>1024</dim>
              <dimIncrement>0x4</dimIncrement>
              <name>REG%s</name>
              <description>${desc1KiB}</description>
              <addressOffset>0x0</addressOffset>
            </register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.peripherals[0]?.registers).toHaveLength(1024);
    const hit = lookupCustomPeripheral(0x4000_0008n, parsed.value);
    expect(hit?.kind === "matched" ? hit.register?.name : null).toBe(
      `P0 ${desc1KiB}`,
    );
  });

  it("keeps text, register, and lookup-step allowances separate for large register arrays with derivedFrom", () => {
    const arrays = Array.from(
      { length: 20 },
      (_, idx) =>
        `<register><dim>1000</dim><dimIncrement>0x4</dimIncrement><name>R${idx}_%s</name><addressOffset>0x${(idx * 0x1000).toString(16)}</addressOffset></register>`,
    ).join("");
    const parsed = parseCmsisSvd(`
      <device><name>DerivedArraysSvd</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            ${arrays}
            <register derivedFrom="R0_0">
              <name>ALIAS</name>
              <addressOffset>0x20000</addressOffset>
            </register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.peripherals[0]?.registers).toHaveLength(20_001);
    const aliasHit = lookupCustomPeripheral(0x4002_0000n, parsed.value);
    expect(
      aliasHit?.kind === "matched" ? aliasHit.register?.mnemonic : null,
    ).toBe("P0_ALIAS");
  });

  it("caches padded derivedFrom attributes across nested dim cluster expansions without quadratic trimming", () => {
    const paddedRef = `${" ".repeat(256 * 1024)}R0`;
    const start = performance.now();
    const parsed = parseCmsisSvd(`
      <device><name>PaddedDerivedSvd</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <cluster>
              <dim>8</dim>
              <dimIncrement>0x10000</dimIncrement>
              <name>OUTER%s</name>
              <addressOffset>0x0</addressOffset>
              <cluster>
                <dim>512</dim>
                <dimIncrement>0x10</dimIncrement>
                <name>INNER%s</name>
                <addressOffset>0x0</addressOffset>
                <register><name>R0</name><description>Base reg</description><addressOffset>0x0</addressOffset></register>
                <register derivedFrom="${paddedRef}"><name>R1</name><addressOffset>0x4</addressOffset></register>
              </cluster>
            </cluster>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.peripherals[0]?.registers).toHaveLength(8_192);
    const hit = lookupCustomPeripheral(0x4000_0004n, parsed.value);
    expect(hit?.kind === "matched" ? hit.register?.name : null).toBe(
      "P0 Base reg",
    );
  });

  it("resolves dotted derivedFrom references to registers inherited or overridden by derived peripherals", () => {
    const parsed = parseCmsisSvd(`
      <device><name>InheritedDottedRefSvd</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <register><name>R0</name><description>From P0</description><addressOffset>0x0</addressOffset><size>16</size></register>
            <register><name>R1</name><description>Original R1</description><addressOffset>0x4</addressOffset></register>
          </registers>
        </peripheral>
        <peripheral derivedFrom="P0">
          <name>P1</name>
          <baseAddress>0x40001000</baseAddress>
        </peripheral>
        <peripheral derivedFrom="P0">
          <name>P1_OVR</name>
          <baseAddress>0x40002000</baseAddress>
          <registers>
            <register><name>R1</name><description>Overridden R1</description><addressOffset>0x4</addressOffset><size>8</size></register>
          </registers>
        </peripheral>
        <peripheral>
          <name>P2</name>
          <baseAddress>0x40003000</baseAddress>
          <registers>
            <register derivedFrom="P1.R0"><name>COPY_INH</name><addressOffset>0x0</addressOffset></register>
            <register derivedFrom="P1_OVR.R1"><name>COPY_OVR</name><addressOffset>0x4</addressOffset></register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const inhHit = lookupCustomPeripheral(0x4000_3000n, parsed.value);
    expect(inhHit?.kind === "matched" ? inhHit.register : null).toMatchObject({
      mnemonic: "P2_COPY_INH",
      name: "P2 From P0",
      sizeBytes: 2,
    });
    const ovrHit = lookupCustomPeripheral(0x4000_3004n, parsed.value);
    expect(ovrHit?.kind === "matched" ? ovrHit.register : null).toMatchObject({
      mnemonic: "P2_COPY_OVR",
      name: "P2 Overridden R1",
      sizeBytes: 1,
    });
  });

  it("indexes Devicetree ranges, caches repeated leaf translations, and bounds combined translation steps", () => {
    const baseDt = sampleDevicetree();
    const mkProp = (
      name: string,
      opts: {
        cells?: number[];
        strings?: string[];
        reg?: { address: string; size: string }[];
        bytes?: number;
      },
    ) =>
      buildProp(name, {
        bytes: opts.bytes ?? (opts.cells ? opts.cells.length * 4 : 0),
        ...(opts.cells === undefined ? {} : { cells: opts.cells }),
        ...(opts.strings === undefined ? {} : { strings: opts.strings }),
        ...(opts.reg === undefined ? {} : { reg: opts.reg }),
      });

    // 1. Deep bus chain (64 ancestors x 1024 disjoint tuples each) + 1024 repeated leaf reg entries
    const disjointCells: number[] = [];
    for (let i = 0; i < 1024; i += 1) {
      disjointCells.push(i * 0x1000, i * 0x1000, 0x1000);
    }
    const chainNodes: {
      path: string;
      parent: string | null;
      offset: number;
      properties: ReturnType<typeof mkProp>[];
    }[] = [
      {
        path: "/",
        parent: null,
        offset: 0,
        properties: [
          mkProp("#address-cells", { cells: [1] }),
          mkProp("#size-cells", { cells: [1] }),
        ],
      },
    ];
    let parentPath = "/";
    for (let depth = 0; depth < 64; depth += 1) {
      const p = parentPath === "/" ? `/b${depth}` : `${parentPath}/b${depth}`;
      chainNodes.push({
        path: p,
        parent: parentPath,
        offset: (depth + 1) * 64,
        properties: [
          mkProp("#address-cells", { cells: [1] }),
          mkProp("#size-cells", { cells: [1] }),
          mkProp("ranges", { cells: disjointCells }),
        ],
      });
      parentPath = p;
    }
    const repeatedRegs = Array.from({ length: 1024 }, () => ({
      address: `0x${(1023 * 0x1000).toString(16)}`,
      size: "0x100",
    }));
    chainNodes.push({
      path: `${parentPath}/leaf@3ff000`,
      parent: parentPath,
      offset: 9000,
      properties: [
        mkProp("compatible", { strings: ["vendor,leaf"] }),
        mkProp("reg", { reg: repeatedRegs }),
      ],
    });

    const mkDt = (nodes: typeof chainNodes) => ({
      ...baseDt,
      nodes,
      coverage: {
        ...baseDt.coverage,
        examined_nodes: nodes.length,
      },
    });

    const t0 = performance.now();
    const fastRes = hardwareProfileFromDevicetree(mkDt(chainNodes));
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(fastRes.ok).toBe(true);
    if (fastRes.ok) {
      expect(fastRes.value.peripherals).toHaveLength(1024);
      expect(fastRes.value.peripherals[0]?.baseAddress).toBe("0x3ff000");
    }

    // 2. Overlapping pathological ranges with distinct reg addresses fail closed under the step budget.
    const overlapCells: number[] = [];
    for (let i = 0; i < 1000; i += 1) {
      overlapCells.push(0x0, 0x1000_0000, 0x1000_0000);
    }
    const distinctRegs = Array.from({ length: 100 }, (_, i) => ({
      address: `0x${(i * 0x100).toString(16)}`,
      size: "0x100",
    }));
    const overlapNodes = [
      {
        path: "/",
        parent: null,
        offset: 0,
        properties: [
          mkProp("#address-cells", { cells: [1] }),
          mkProp("#size-cells", { cells: [1] }),
        ],
      },
      {
        path: "/soc",
        parent: "/",
        offset: 64,
        properties: [
          mkProp("#address-cells", { cells: [1] }),
          mkProp("#size-cells", { cells: [1] }),
          mkProp("ranges", { cells: overlapCells }),
        ],
      },
      {
        path: "/soc/dev@0",
        parent: "/soc",
        offset: 128,
        properties: [
          mkProp("compatible", { strings: ["vendor,dev"] }),
          mkProp("reg", { reg: distinctRegs }),
        ],
      },
    ];
    const t1 = performance.now();
    const boundedRes = hardwareProfileFromDevicetree(mkDt(overlapNodes));
    expect(performance.now() - t1).toBeLessThan(1_000);
    expect(boundedRes.ok).toBe(false);
    if (!boundedRes.ok) {
      expect(boundedRes.error).toContain("step allowance");
    }
  });

  it("resolves derivedFrom targeting an instance of an inherited-dim array and preserves competing same-offset registers", () => {
    // 1) OTHER%s inherits <dim>2</dim><dimIndex>A,B</dimIndex> from BASE%s; COPY derives from OTHERB.
    const inheritedArr = parseCmsisSvd(`
      <device><name>InheritedArrSoc</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x40000000</baseAddress>
          <registers>
            <register>
              <name>BASE%s</name>
              <dim>2</dim>
              <dimIncrement>0x4</dimIncrement>
              <dimIndex>A,B</dimIndex>
              <addressOffset>0x0</addressOffset>
              <size>16</size>
              <description>Base channel</description>
            </register>
            <register derivedFrom="BASE%s">
              <name>OTHER%s</name>
              <addressOffset>0x10</addressOffset>
            </register>
            <register derivedFrom="OTHERB">
              <name>COPY</name>
              <addressOffset>0x20</addressOffset>
            </register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(inheritedArr.ok).toBe(true);
    if (inheritedArr.ok) {
      const copyHit = lookupCustomPeripheral(0x4000_0020n, inheritedArr.value);
      expect(copyHit?.kind).toBe("matched");
      if (copyHit?.kind === "matched") {
        expect(copyHit.register).toMatchObject({
          mnemonic: "P0_COPY",
          sizeBytes: 2,
        });
      }
    }

    // 2) Competing read-only RX and write-only TX at offset 0x00 disambiguate by access direction and stay explicit when unknown.
    const competingSvd = parseCmsisSvd(`
      <device><name>UartSoc</name><peripherals>
        <peripheral>
          <name>UART0</name>
          <baseAddress>0x40010000</baseAddress>
          <registers>
            <register>
              <name>RX</name>
              <addressOffset>0x0</addressOffset>
              <access>read-only</access>
            </register>
            <register>
              <name>TX</name>
              <addressOffset>0x0</addressOffset>
              <access>write-only</access>
            </register>
            <register>
              <name>ALT_A</name>
              <addressOffset>0x4</addressOffset>
              <access>read-write</access>
            </register>
            <register>
              <name>ALT_B</name>
              <addressOffset>0x4</addressOffset>
              <access>read-write</access>
            </register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(competingSvd.ok).toBe(true);
    if (competingSvd.ok) {
      const rxHit = lookupCustomPeripheral(0x4001_0000n, competingSvd.value, {
        accessKind: "read",
      });
      expect(rxHit?.kind === "matched" ? rxHit.register?.mnemonic : null).toBe(
        "UART0_RX",
      );
      const txHit = lookupCustomPeripheral(0x4001_0000n, competingSvd.value, {
        accessKind: "write",
      });
      expect(txHit?.kind === "matched" ? txHit.register?.mnemonic : null).toBe(
        "UART0_TX",
      );
      const unknownHit = lookupCustomPeripheral(
        0x4001_0000n,
        competingSvd.value,
      );
      expect(unknownHit?.kind).toBe("matched");
      if (unknownHit?.kind === "matched") {
        expect(unknownHit.register).toBeNull();
        expect(unknownHit.ambiguousRegisters?.map((r) => r.mnemonic)).toEqual([
          "UART0_RX",
          "UART0_TX",
        ]);
      }
      const rwTieHit = lookupCustomPeripheral(
        0x4001_0004n,
        competingSvd.value,
        { accessKind: "write" },
      );
      expect(rwTieHit?.kind).toBe("matched");
      if (rwTieHit?.kind === "matched") {
        expect(rwTieHit.register).toBeNull();
        expect(rwTieHit.ambiguousRegisters?.map((r) => r.mnemonic)).toEqual([
          "UART0_ALT_A",
          "UART0_ALT_B",
        ]);
      }
    }
  });

  it("bounds cross-peripheral derivedFrom dim chains, keeps scalar maps within step budgets, and caches competing-register lookups", () => {
    // 1a) Shallow cross-peripheral scalar chain returns a structured depth-limit error without overflowing the stack.
    const deepScalarPeripherals: string[] = [];
    for (let i = 0; i < 400; i += 1) {
      const base = (0x4000_0000 + i * 0x100).toString(16);
      const derivedAttr = i < 399 ? ` derivedFrom="P${String(i + 1)}.R"` : "";
      deepScalarPeripherals.push(
        `<peripheral><name>P${String(i)}</name><baseAddress>0x${base}</baseAddress><registers><register${derivedAttr}><name>R</name><addressOffset>0x0</addressOffset></register></registers></peripheral>`,
      );
    }
    const deepScalarRes = parseCmsisSvd(
      `<device><name>DeepScalar</name><peripherals>${deepScalarPeripherals.join("")}</peripherals></device>`,
    );
    expect(deepScalarRes.ok).toBe(false);
    if (!deepScalarRes.ok) {
      expect(deepScalarRes.error.kind).toBe("malformed");
      expect(deepScalarRes.error.message).toContain("exceeds maximum depth");
    }

    // 1b) Cross-peripheral placeholder template chain with no exact target hits the shared depth guard instead of recursing unboundedly.
    const deepTemplatePeripherals: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      const base = (0x4100_0000 + i * 0x100).toString(16);
      if (i < 199) {
        deepTemplatePeripherals.push(
          `<peripheral><name>T${String(i)}</name><baseAddress>0x${base}</baseAddress><registers><register derivedFrom="T${String(i + 1)}.REG0"><name>REG%s</name><addressOffset>0x0</addressOffset></register></registers></peripheral>`,
        );
      } else {
        deepTemplatePeripherals.push(
          `<peripheral><name>T${String(i)}</name><baseAddress>0x${base}</baseAddress><registers><register><name>REG%s</name><addressOffset>0x0</addressOffset><dim>2</dim><dimIncrement>4</dimIncrement></register></registers></peripheral>`,
        );
      }
    }
    const deepTemplateRes = parseCmsisSvd(
      `<device><name>DeepTemplate</name><peripherals>${deepTemplatePeripherals.join("")}</peripherals></device>`,
    );
    expect(deepTemplateRes.ok).toBe(false);
    if (!deepTemplateRes.ok) {
      expect(deepTemplateRes.error.kind).toBe("malformed");
      expect(deepTemplateRes.error.message).toContain("exceeds maximum depth");
    }

    // 2) Large scalar register map deriving from a tail scalar does not pay an extra dim-indexing pass per scalar.
    const scalarRegs: string[] = [];
    const scalarCount = 24_000;
    for (let i = 0; i < scalarCount; i += 1) {
      scalarRegs.push(
        `<register derivedFrom="T"><name>R${String(i)}</name><addressOffset>${String(i * 4)}</addressOffset></register>`,
      );
    }
    scalarRegs.push(
      `<register><name>T</name><addressOffset>${String(scalarCount * 4)}</addressOffset><size>16</size></register>`,
    );
    const largeScalarRes = parseCmsisSvd(
      `<device><name>LargeScalar</name><peripherals><peripheral><name>BIG</name><baseAddress>0x42000000</baseAddress><registers>${scalarRegs.join("")}</registers></peripheral></peripherals></device>`,
    );
    expect(largeScalarRes.ok).toBe(true);
    if (largeScalarRes.ok) {
      expect(largeScalarRes.value.peripherals[0]?.registers).toHaveLength(
        scalarCount + 1,
      );
      const firstHit = lookupCustomPeripheral(
        0x4200_0000n,
        largeScalarRes.value,
      );
      expect(
        firstHit?.kind === "matched" ? firstHit.register?.sizeBytes : null,
      ).toBe(2);
    }

    // 3) Precomputed per-offset / per-direction selection avoids rescanning thousands of competing registers across repeated lookups.
    const competingRegs: CustomPeripheralWindow["registers"] = Array.from(
      { length: 10_000 },
      (_, idx) => ({
        offset: 0n,
        mnemonic: `REG_${String(idx)}`,
        name: `Register ${String(idx)}`,
        sizeBytes: 4,
        access: idx === 0 ? "read-only" : "write-only",
      }),
    );
    const denseProfile: CustomHardwareProfile = {
      id: "dense-competing-profile",
      sourceKind: "cmsis_svd",
      sourceSha256: null,
      model: "DenseSoc",
      memory: [],
      peripherals: [
        {
          name: "DENSE0",
          baseAddress: "0x43000000",
          baseAddressValue: 0x4300_0000n,
          sizeBytes: 0x100,
          bus: null,
          compatible: [],
          status: null,
          registers: competingRegs,
        },
      ],
      devices: [],
      limitations: [],
    };
    const startMs = Date.now();
    for (let i = 0; i < 5_000; i += 1) {
      const readHit = lookupCustomPeripheral(0x4300_0000n, denseProfile, {
        accessKind: "read",
      });
      expect(
        readHit?.kind === "matched" ? readHit.register?.mnemonic : null,
      ).toBe("REG_0");
      const writeHit = lookupCustomPeripheral(0x4300_0000n, denseProfile, {
        accessKind: "write",
      });
      expect(
        writeHit?.kind === "matched" ? writeHit.register : "bad",
      ).toBeNull();
      const byteHit = lookupCustomPeripheral(0x4300_0002n, denseProfile, {
        matchContainingRegister: true,
        accessKind: "read",
      });
      expect(
        byteHit?.kind === "matched" ? byteHit.register?.mnemonic : null,
      ).toBe("REG_0");
    }
    expect(Date.now() - startMs).toBeLessThan(5_000);

    // 4) Deferred lookup dependency (COPY_A -> A0, A%s -> BASE%s, B%s -> A%s, BASE%s[2], COPY_B -> B1)
    //    must not permanently mark B%s as non-dim while A%s is still resolving.
    const deferredDimRes = parseCmsisSvd(`
      <device><name>DeferredDim</name><peripherals>
        <peripheral>
          <name>P0</name>
          <baseAddress>0x44000000</baseAddress>
          <registers>
            <register derivedFrom="A0"><name>COPY_A</name><addressOffset>0x0</addressOffset></register>
            <register derivedFrom="BASE%s"><name>A%s</name><addressOffset>0x10</addressOffset></register>
            <register derivedFrom="A%s"><name>B%s</name><addressOffset>0x20</addressOffset></register>
            <register><name>BASE%s</name><addressOffset>0x30</addressOffset><dim>2</dim><dimIncrement>4</dimIncrement><size>16</size></register>
            <register derivedFrom="B1"><name>COPY_B</name><addressOffset>0x40</addressOffset></register>
          </registers>
        </peripheral>
      </peripherals></device>
    `);
    expect(deferredDimRes.ok).toBe(true);
    if (deferredDimRes.ok) {
      const copyB = lookupCustomPeripheral(0x4400_0040n, deferredDimRes.value);
      expect(copyB?.kind).toBe("matched");
      if (copyB?.kind === "matched") {
        expect(copyB.register).toMatchObject({
          mnemonic: "P0_COPY_B",
          sizeBytes: 2,
        });
      }
    }

    // 5) Shared-prefix placeholder templates with distinct suffixes (R%s_S0..R%s_S19999 -> R_TAIL)
    //    must index both bounds and cache completed lookups without quadratic bucket rescans.
    const suffixRegs: string[] = [];
    const suffixCount = 20_000;
    for (let i = 0; i < suffixCount; i += 1) {
      suffixRegs.push(
        `<register derivedFrom="R_TAIL"><name>R%s_S${String(i)}</name><addressOffset>${String(i * 4)}</addressOffset></register>`,
      );
    }
    suffixRegs.push(
      `<register><name>R_TAIL</name><addressOffset>${String(suffixCount * 4)}</addressOffset><size>16</size></register>`,
    );
    const suffixStartMs = Date.now();
    const suffixRes = parseCmsisSvd(
      `<device><name>SuffixBuckets</name><peripherals><peripheral><name>SB</name><baseAddress>0x45000000</baseAddress><registers>${suffixRegs.join("")}</registers></peripheral></peripherals></device>`,
    );
    expect(suffixRes.ok).toBe(true);
    expect(Date.now() - suffixStartMs).toBeLessThan(10_000);

    // 6) Nested prefix-matching scalar declarations (R..R^10 -> R^10TAIL) must cache completed
    //    scalar resolutions rather than treating skipped active candidates as deferring the resolved tail.
    const prefixChainRegs: string[] = [];
    const prefixTail = `${"R".repeat(10)}TAIL`;
    for (let i = 1; i <= 10; i += 1) {
      prefixChainRegs.push(
        `<register derivedFrom="${prefixTail}"><name>${"R".repeat(i)}</name><addressOffset>${String((i - 1) * 4)}</addressOffset></register>`,
      );
    }
    prefixChainRegs.push(
      `<register><name>${prefixTail}</name><addressOffset>40</addressOffset><size>16</size></register>`,
    );
    const prefixChainRes = parseCmsisSvd(
      `<device><name>PrefixChain</name><peripherals><peripheral><name>PC</name><baseAddress>0x46000000</baseAddress><registers>${prefixChainRegs.join("")}</registers></peripheral></peripherals></device>`,
    );
    expect(prefixChainRes.ok).toBe(true);
    if (prefixChainRes.ok) {
      expect(prefixChainRes.value.peripherals[0]?.registers).toHaveLength(11);
      const hit0 = lookupCustomPeripheral(0x4600_0000n, prefixChainRes.value);
      expect(hit0?.kind === "matched" ? hit0.register?.sizeBytes : null).toBe(
        2,
      );
    }
  });
});
