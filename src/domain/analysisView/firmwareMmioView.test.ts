import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { describe, expect, it } from "vitest";
import { AnalysisInputError } from "../analysisErrorCore.js";
import { parseFirmwareMmioSynthesis } from "../firmware/firmwareMmioSynthesisParser.js";
import { parseSvdPeripheralMap } from "../firmware/firmwareSvdPeripherals.js";
import { projectAnalysisView } from "./analysisView.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";

/** RISC-V `lui a5, page` + `lw a4, 4(a5)` for each page, repeated per count. */
const riscvPageLoads = (pages: readonly (readonly [number, number])[]) => {
  const words: number[] = [];
  for (const [page, count] of pages) {
    for (let i = 0; i < count; i += 1) {
      words.push(((page << 12) | (15 << 7) | 0x37) >>> 0);
      words.push(((4 << 20) | (15 << 15) | (2 << 12) | (14 << 7) | 0x03) >>> 0);
    }
  }
  const bytes = Buffer.alloc(words.length * 4);
  words.forEach((word, index) => bytes.writeUInt32LE(word, index * 4));
  return bytes;
};

/** 20 MMIO pages: page 0x10000 is the SVD peripheral UART0 and has the most accesses. */
const report = () => {
  const pages = Array.from(
    { length: 20 },
    (_, i) => [0x10000 + i, i === 0 ? 3 : 1] as const,
  );
  const scanBytes = riscvPageLoads(pages);
  const svd = parseSvdPeripheralMap(
    `<device><peripherals><peripheral><name>UART0</name><baseAddress>0x10000000</baseAddress><addressBlock><offset>0</offset><size>0x1000</size><usage>registers</usage></addressBlock><registers><register><name>STATUS</name><addressOffset>0x4</addressOffset></register></registers></peripheral></peripherals></device>`,
  );
  if (!svd.ok) throw new Error("expected SVD");
  const parsed = parseFirmwareMmioSynthesis({
    artifact: {
      path: "/fixtures/riscv.bin",
      sha256: "d".repeat(64),
      bytes: scanBytes.length,
    },
    architecture: "riscv32",
    baseAddressHex: "0x08000000",
    scanOffset: 0,
    maxScanBytes: scanBytes.length,
    maxWindowInstructions: 4,
    mmioOnly: true,
    scanBytes,
    svdSupplied: true,
    svdPeripherals: svd.value.peripherals,
    svdSkipped: [],
  });
  if (!parsed.ok) throw new Error("expected report");
  return parsed.value;
};

const project = (view: unknown) =>
  projectAnalysisView(
    {
      predicateType: "rea.analysis",
      evidenceId: `ev_${"e".repeat(64)}`,
      operation: "inspect_firmware_mmio",
      normalizedResult: report(),
      limitations: [],
      artifact: { path: "/fixtures/riscv.bin", sha256: "d".repeat(64) },
    },
    analysisViewRequestSchema.parse(view),
  );

const page = (view: Record<string, unknown>) => {
  const res = project({ kind: "firmware-mmio", ...view });
  if (!res.ok) throw res.error;
  return res.value as unknown as {
    items: Record<string, unknown>[];
    coverage: { total: number; next_offset: number | null };
  };
};

describe("firmware-mmio analysis view", () => {
  it("summarizes the 16 most-accessed groups without their lists, which group pages keep", () => {
    const res = project({ kind: "summary" });
    if (!res.ok) throw res.error;
    const summary = (
      res.value as unknown as {
        summary: {
          peripheral_group_count: number;
          top_peripheral_groups: Record<string, unknown>[];
        };
      }
    ).summary;
    expect(summary.peripheral_group_count).toBe(20);
    expect(summary.top_peripheral_groups).toHaveLength(16);
    expect(summary.top_peripheral_groups[0]).toMatchObject({
      base_address: "0x10000000",
      peripheral_name: "UART0",
      access_count: 3,
      distinct_address_count: 1,
    });
    for (const group of summary.top_peripheral_groups) {
      expect(group).not.toHaveProperty("distinct_addresses");
      expect(group).not.toHaveProperty("register_names");
      expect(group).not.toHaveProperty("sample_instruction_addresses");
    }

    const groups = page({ collection: "peripheral_groups", limit: 1 });
    expect(groups.items[0]).toMatchObject({
      peripheral_name: "UART0",
      distinct_addresses: ["0x10000004"],
      register_names: ["STATUS"],
      sample_instruction_addresses: expect.any(Array),
    });
    expect(groups.coverage).toMatchObject({ total: 20, next_offset: 1 });
  });

  it("filters accesses and groups by exact peripheral, region and access kind", () => {
    const uart = page({
      collection: "accesses",
      peripheral_name: "UART0",
      limit: 2,
    });
    expect(uart.items).toHaveLength(2);
    expect(uart.items.every((row) => row.peripheral_name === "UART0")).toBe(
      true,
    );
    expect(uart.coverage).toMatchObject({ total: 3, next_offset: 2 });
    const rest = page({
      collection: "accesses",
      peripheral_name: "UART0",
      offset: 2,
    });
    expect(rest.items).toMatchObject([{ source_index: 2 }]);

    expect(
      page({ collection: "accesses", peripheral_name: "GPIO" }).items,
    ).toEqual([]);
    expect(
      page({ collection: "accesses", access_kind: "store" }).items,
    ).toEqual([]);
    expect(
      page({ collection: "accesses", access_kind: "load" }).coverage.total,
    ).toBe(22);
    expect(
      page({
        collection: "peripheral_groups",
        region_kind: "architectural_mmio",
      }).coverage.total,
    ).toBe(19);
  });

  it("refuses filters a collection cannot apply instead of ignoring them", () => {
    for (const view of [
      { collection: "anomalies", peripheral_name: "UART0" },
      { collection: "anomalies", region_kind: "svd_peripheral" },
      { collection: "peripheral_groups", access_kind: "load" },
    ]) {
      const res = project({ kind: "firmware-mmio", ...view });
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      const field = Object.keys(view).find((key) => key !== "collection");
      expect(res.error).toBeInstanceOf(AnalysisInputError);
      expect((res.error as AnalysisInputError).issues).toMatchObject([
        {
          path: ["view", field],
          message: expect.stringContaining("does not support"),
        },
      ]);
    }
    expect(project({ kind: "firmware-mmio", collection: "anomalies" }).ok).toBe(
      true,
    );
  });
});

it("keeps filtered SVD access identities across byte-bounded MMIO pages", () => {
  const template = report();
  const access = template.accesses[0]!;
  const ids = Array.from({ length: 40 }, (_, index) => index);
  const expected = ids.map((index) => index * 2 + 1);
  const name = "UART_" + "x".repeat(31_000);
  const accesses = ids.flatMap((index) => [
    {
      ...access,
      peripheral_name: "OTHER",
      instruction_address: "0x" + (0x8000000 + index * 8).toString(16),
    },
    {
      ...access,
      peripheral_name: name,
      instruction_address: "0x" + (0x8000004 + index * 8).toString(16),
    },
  ]);
  const fixture = { ...template, accesses };
  const source = {
    evidenceId: `ev_${"a".repeat(64)}`,
    predicateType: "rea.analysis",
    operation: "inspect_firmware_mmio",
    normalizedResult: fixture,
    limitations: [],
  };
  const read = (offset: number) => {
    const result = projectAnalysisView(source, {
      kind: "firmware-mmio",
      collection: "accesses",
      peripheral_name: name,
      offset,
      limit: expected.length,
    });
    if (!result.ok) throw result.error;
    if (result.value.kind !== "firmware-mmio")
      throw new Error("Unexpected view");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value;
  };
  const first = read(0);
  expect(first.coverage.total).toBe(expected.length);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.items.length);
  if (next === null) throw new Error("Expected continuation");
  const second = read(next);
  expect(second.coverage).toMatchObject({
    total: expected.length,
    next_offset: null,
  });
  expect(
    [...first.items, ...second.items].map((row) => row.source_index),
  ).toEqual(expected);
});
