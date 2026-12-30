import { describe, expect, it } from "vitest";

import { ParseFailureError } from "../parseFailure.js";
import {
  hasRegfHiveHeader,
  parseRegfHive,
  regfBaseChecksum,
  type RegfHiveSource,
} from "./regfHive.js";
import {
  REGF_FIXTURE_FILETIME,
  REGF_FIXTURE_NAME,
  regfHiveFixture,
  type RegfFixtureOptions,
} from "./regfHive.fixture.js";

const sourceOf = (bytes: Buffer, budgetBytes = 1 << 30, binLimit = 100) => {
  const reads: { offset: number; length: number }[] = [];
  const source: RegfHiveSource = {
    budgetBytes,
    binLimit,
    read: (offset, length) => {
      reads.push({ offset, length });
      return Promise.resolve(bytes.subarray(offset, offset + length));
    },
  };
  return { source, reads };
};

const parse = (options: RegfFixtureOptions = {}, budgetBytes?: number) => {
  const bytes = regfHiveFixture(options);
  return parseRegfHive(bytes.length, sourceOf(bytes, budgetBytes).source);
};

const kinds = (layout: Awaited<ReturnType<typeof parse>>) =>
  layout.metadata.diagnostics.map(({ kind }) => kind);

describe("registry hive recognition", () => {
  const prefix = (options?: RegfFixtureOptions) => {
    const bytes = regfHiveFixture(options);
    return { prefix: bytes.subarray(0, 8192), size: bytes.length };
  };

  it("claims a primary hive on its signature, version and file type", () => {
    const { prefix: head, size } = prefix();
    expect(hasRegfHiveHeader(head, size)).toBe(true);
  });

  it.each([
    ["a transaction log", { fileType: 1 }],
    ["a major version other than 1", { major: 2 }],
  ])("does not claim %s", (_name, options) => {
    const { prefix: head, size } = prefix(options);
    expect(hasRegfHiveHeader(head, size)).toBe(false);
  });

  it("does not claim a short file or another signature", () => {
    const { prefix: head } = prefix();
    expect(hasRegfHiveHeader(head, 4095)).toBe(false);
    const other = Buffer.from(head);
    other.write("hbin", 0, "latin1");
    expect(hasRegfHiveHeader(other, other.length)).toBe(false);
    expect(hasRegfHiveHeader(head.subarray(0, 31), 8192)).toBe(false);
  });
});

describe("registry hive base block", () => {
  it("reports base-block facts and one region per hive bin for a clean hive", async () => {
    const layout = await parse({
      bins: [{}, { size: 8192, cells: [{ size: 8192 - 32 }] }],
    });
    expect(layout.complete).toBe(true);
    expect(layout.limitations).toEqual([]);
    expect(layout.metadata).toEqual({
      kind: "regf-hive",
      file_size: 4096 + 4096 + 8192,
      major_version: 1,
      minor_version: 5,
      file_format: 1,
      primary_sequence: 7,
      secondary_sequence: 7,
      sequences_match: true,
      checksum: {
        stored: layout.metadata.checksum.computed,
        computed: layout.metadata.checksum.computed,
        matches: true,
      },
      last_written_filetime: REGF_FIXTURE_FILETIME.toString(),
      last_written: new Date(
        Number((REGF_FIXTURE_FILETIME - 116_444_736_000_000_000n) / 10_000n),
      ).toISOString(),
      embedded_file_name: REGF_FIXTURE_NAME,
      root_cell_offset: 32,
      hive_bins_data_size: 4096 + 8192,
      hive_bins_end: 4096 + 4096 + 8192,
      bin_count: 2,
      cell_count: 3,
      allocated_cell_count: 1,
      free_cell_count: 2,
      traversal: "walked",
      diagnostics: [],
      diagnostics_omitted: 0,
    });
    expect(
      layout.regions.map(({ path, offset, length }) => [path, offset, length]),
    ).toEqual([
      ["bins/000000.hbin", 4096, 4096],
      ["bins/000001.hbin", 8192, 8192],
    ]);
    expect(layout.regions[0]!.metadata).toEqual({
      kind: "regf-hive-bin",
      index: 0,
      file_offset: 4096,
      size: 4096,
      bin_offset: 0,
      cell_count: 2,
      allocated_cell_count: 1,
      free_cell_count: 1,
      allocated_bytes: 64,
      free_bytes: 4096 - 32 - 64,
      cells_examined: true,
      stopped_at: null,
    });
  });

  it("reports a dirty hive as a diagnostic and still walks its bins", async () => {
    const layout = await parse({ primary: 9, secondary: 8 });
    expect(layout.metadata.sequences_match).toBe(false);
    expect(layout.metadata.diagnostics).toMatchObject([
      { kind: "dirty", offset: 4 },
    ]);
    expect(layout.metadata.bin_count).toBe(1);
    expect(layout.complete).toBe(true);
  });

  it("reports a checksum mismatch as a diagnostic and still walks its bins", async () => {
    const layout = await parse({ checksum: 0x1234 });
    expect(layout.metadata.checksum).toMatchObject({
      stored: 0x1234,
      matches: false,
    });
    expect(layout.metadata.diagnostics).toMatchObject([
      { kind: "checksum_mismatch", offset: 508 },
    ]);
    expect(layout.metadata.bin_count).toBe(1);
  });

  it("folds the base-block checksum the way the format documents", () => {
    expect(regfBaseChecksum(Buffer.alloc(4096))).toBe(1);
    const ones = Buffer.alloc(4096);
    ones.writeUInt32LE(0xffff_ffff, 0);
    expect(regfBaseChecksum(ones)).toBe(0xffff_fffe);
    const some = Buffer.alloc(4096);
    some.writeUInt32LE(0x1111, 0);
    some.writeUInt32LE(0x0101, 8);
    expect(regfBaseChecksum(some)).toBe(0x1111 ^ 0x0101);
  });

  it("refuses a file shorter than its base block and a non-primary file", async () => {
    const bytes = regfHiveFixture();
    await expect(
      parseRegfHive(100, sourceOf(bytes.subarray(0, 100)).source),
    ).rejects.toMatchObject({ failure: { kind: "truncated" } });
    await expect(parse({ fileType: 1 })).rejects.toBeInstanceOf(
      ParseFailureError,
    );
  });

  it("reports a root cell outside the hive bins", async () => {
    const layout = await parse({ rootCell: 1 << 20 });
    expect(kinds(layout)).toEqual(["root_cell_outside_bins"]);
  });
});

describe("registry hive bin and cell framing", () => {
  it("lists the bins that are present when the file ends inside the declared bins", async () => {
    const full = regfHiveFixture({ bins: [{}, {}, {}] });
    const layout = await parseRegfHive(
      4096 * 3 + 100,
      sourceOf(full.subarray(0, 4096 * 3 + 100)).source,
    );
    expect(layout.metadata.bin_count).toBe(2);
    expect(kinds(layout)).toEqual(["bins_past_end", "bad_bin_size"]);
    expect(layout.complete).toBe(false);
    expect(layout.limitations.join(" ")).toContain("offset 12288");
  });

  it("stops listing at the bin count limit and reports the rest as unwalked", async () => {
    const bytes = regfHiveFixture({ bins: [{}, {}, {}] });
    const { source, reads } = sourceOf(bytes, undefined, 2);
    const layout = await parseRegfHive(bytes.length, source);
    expect(layout.regions).toHaveLength(2);
    expect(layout.complete).toBe(false);
    expect(layout.metadata).toMatchObject({ traversal: "stopped" });
    expect(kinds(layout)).toEqual(["bin_limit_reached"]);
    expect(layout.limitations.join(" ")).toContain(
      "artifact_limits.regf_hive.bin_count (2)",
    );
    expect(reads.every(({ offset }) => offset < 3 * 4096)).toBe(true);
  });

  it("reports data after the declared bins as a coverage gap", async () => {
    const layout = await parse({ trailing: 4096 });
    expect(layout.metadata.diagnostics).toMatchObject([
      { kind: "trailing_bytes", offset: 8192 },
    ]);
    expect(layout.complete).toBe(false);
  });

  it("stays complete when every byte after the declared bins is zero", async () => {
    const layout = await parse({ trailing: 200_000, trailingFill: 0 });
    expect(layout.metadata.diagnostics).toMatchObject([
      { kind: "trailing_zero_bytes", offset: 8192 },
    ]);
    expect(layout.complete).toBe(true);
    expect(layout.limitations).toEqual([]);
  });

  it("finds data in a later part of the tail", async () => {
    const bytes = regfHiveFixture({ trailing: 200_000, trailingFill: 0 });
    bytes[bytes.length - 1] = 1;
    const layout = await parseRegfHive(bytes.length, sourceOf(bytes).source);
    expect(kinds(layout)).toEqual(["trailing_bytes"]);
  });

  it("does not call an unread tail zero when the read allowance runs out", async () => {
    const layout = await parse({ trailing: 4096, trailingFill: 0 }, 8192);
    expect(kinds(layout)).toEqual(["trailing_bytes"]);
    expect(layout.complete).toBe(false);
  });

  it.each([
    ["before a hive bin", { bins: [{}, {}] }, 8192],
    ["inside a hive bin", { bins: [{}] }, 4096 + 64],
    ["inside the zero tail", { trailing: 4096, trailingFill: 0 }, 8192],
  ])(
    "names the read limit and its value when it runs out %s",
    async (_name, options, budgetBytes) => {
      const layout = await parse(options, budgetBytes);
      expect(layout.complete).toBe(false);
      expect(layout.limitations.join(" ")).toContain(
        `artifact_limits.expanded_bytes (${String(budgetBytes)} bytes) ran out; raise it`,
      );
    },
  );

  it("reports no last written time for a zero FILETIME", async () => {
    const bytes = regfHiveFixture();
    bytes.writeBigUInt64LE(0n, 12);
    bytes.writeUInt32LE(regfBaseChecksum(bytes), 508);
    const layout = await parseRegfHive(bytes.length, sourceOf(bytes).source);
    expect(layout.metadata).toMatchObject({
      last_written_filetime: "0",
      last_written: null,
    });
  });

  it.each([
    ["a bad signature", { signature: "hxxx" }, "bad_bin_signature"],
    ["an unaligned size", { size: 4100 }, "bad_bin_size"],
    ["a wrong bin offset", { binOffset: 5 }, "bin_offset_mismatch"],
  ] as const)(
    "stops at a second bin with %s and keeps the first",
    async (_name, bin, kind) => {
      const layout = await parse({ bins: [{}, bin, {}] });
      expect(layout.metadata.bin_count).toBe(1);
      expect(layout.metadata.traversal).toBe("stopped");
      expect(layout.metadata.diagnostics).toContainEqual(
        expect.objectContaining({ kind, offset: 8192 }),
      );
      expect(layout.complete).toBe(false);
    },
  );

  it("stops inside a bin on a zero cell but walks the next bin", async () => {
    const layout = await parse({
      bins: [
        {
          cells: [
            { size: 64, allocated: true },
            { size: 64, rawSize: 0 },
          ],
        },
        {},
      ],
    });
    expect(layout.metadata.bin_count).toBe(2);
    expect(layout.regions[0]!.metadata).toMatchObject({
      cell_count: 1,
      cells_examined: false,
      stopped_at: 4096 + 32 + 64,
    });
    expect(layout.regions[1]!.metadata.cells_examined).toBe(true);
    expect(layout.metadata.diagnostics).toMatchObject([
      { kind: "bad_cell_size", offset: 4096 + 32 + 64 },
    ]);
    expect(layout.complete).toBe(false);
  });

  it("stops inside a bin on a cell that ends past it", async () => {
    const layout = await parse({
      bins: [
        {
          cells: [
            { size: 64, allocated: true },
            { size: 64, rawSize: 8192 },
          ],
        },
      ],
    });
    expect(layout.metadata.diagnostics).toMatchObject([
      { kind: "cell_past_bin", offset: 4096 + 32 + 64 },
    ]);
  });

  it("refuses a cell size that is not a multiple of eight", async () => {
    const layout = await parse({
      bins: [{ cells: [{ size: 64, rawSize: -66 }] }],
    });
    expect(kinds(layout)).toEqual(["bad_cell_size"]);
  });

  it("walks a bin larger than one read window with bounded reads", async () => {
    const size = 1 << 20;
    const bytes = regfHiveFixture({
      bins: [
        {
          size,
          cells: [
            { size: 400_000, allocated: true },
            { size: 400_000, allocated: true },
            { size: size - 32 - 800_000 },
          ],
        },
      ],
    });
    const { source, reads } = sourceOf(bytes);
    const layout = await parseRegfHive(bytes.length, source);
    expect(layout.metadata).toMatchObject({
      bin_count: 1,
      cell_count: 3,
      allocated_cell_count: 2,
      traversal: "walked",
    });
    expect(Math.max(...reads.map(({ length }) => length))).toBeLessThanOrEqual(
      64 * 1024,
    );
    expect(reads.reduce((sum, { length }) => sum + length, 0)).toBeLessThan(
      bytes.length / 4,
    );
  });

  it("stops when the read allowance runs out and says which bin it reached", async () => {
    const layout = await parse({ bins: [{}, {}, {}, {}] }, 8192 + 64);
    expect(layout.metadata.traversal).toBe("budget_exhausted");
    expect(layout.metadata.bin_count).toBeLessThan(4);
    expect(kinds(layout)).toContain("read_budget_exhausted");
    expect(layout.complete).toBe(false);
  });

  it("counts the base block against the read allowance", async () => {
    const layout = await parse({ bins: [{}] }, 4096);
    expect(layout.metadata.traversal).toBe("budget_exhausted");
    expect(layout.metadata.bin_count).toBe(0);
  });

  it("keeps the first diagnostics and counts the rest", async () => {
    const broken = { cells: [{ size: 64, rawSize: 0 }] };
    const layout = await parse({
      bins: Array.from({ length: 70 }, () => broken),
    });
    expect(layout.metadata.diagnostics).toHaveLength(64);
    expect(layout.metadata.diagnostics_omitted).toBe(6);
    expect(layout.limitations).toHaveLength(65);
    expect(layout.limitations.at(-1)).toBe(
      "6 further framing problem(s) are not listed.",
    );
  });

  it("reports a hive bins size that is not a whole number of pages", async () => {
    const layout = await parse({ binsSize: 4096 + 8 });
    expect(kinds(layout)).toContain("bins_size_unaligned");
  });

  it("does not walk the bins of an unsupported major version", async () => {
    const layout = await parse({ major: 2 });
    expect(kinds(layout)).toEqual(["unsupported_version"]);
    expect(layout.metadata.bin_count).toBe(0);
    expect(layout.metadata.traversal).toBe("not_walked");
  });
});
