import { hash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { expect, it } from "vitest";

async function packedCoverage() {
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const { default: Reporter } =
    await import("../../../scripts/ci/coverage-blob-reporter.mjs");
  const provider = await coverage.getProvider();
  provider.generateReports = async () => {};
  const map = provider.createCoverageMap();
  const location = {
    start: { line: 1, column: 0 },
    end: { line: 1, column: 2 },
  };
  map.addFileCoverage({
    path: "branch.ts",
    statementMap: { 0: location },
    s: { 0: 2 },
    fnMap: { 0: { name: "check", decl: location, loc: location, line: 1 } },
    f: { 0: 3 },
    branchMap: {
      0: {
        type: "if",
        line: 1,
        loc: location,
        locations: [location, location],
      },
    },
    b: { 0: [1, 0] },
  });
  const reporter = new Reporter({});
  reporter.onCoverage(map);
  const [version, locations, counters] = String(reporter.coverage).split(":");
  const row: unknown[] = JSON.parse(
    zstdDecompressSync(Buffer.from(counters!, "base64")).toString(),
  )["branch.ts"];
  map.addFileCoverage({
    path: "empty.json",
    statementMap: {},
    s: {},
    fnMap: {},
    f: {},
    branchMap: {},
    b: {},
  });
  const combined = new Reporter({});
  combined.onCoverage(map);
  return {
    provider,
    combined: combined.coverage,
    valid: reporter.coverage,
    withCounts: (index: number, counts: unknown[]) => {
      const encoded = JSON.stringify({ "branch.ts": row.with(index, counts) });
      return `${version}:${locations}:${zstdCompressSync(encoded).toString("base64")}`;
    },
  };
}

it("rejects non-numeric branch counts in packed coverage rows", async () => {
  const { provider, withCounts } = await packedCoverage();
  await expect(
    provider.mergeReports([withCounts(2, [[1, "x"]])]),
  ).rejects.toThrow("Invalid coverage counters");
});

it("preserves Istanbul's fallback for non-numeric scalar counts on either side", async () => {
  const { provider, valid, withCounts } = await packedCoverage();
  const results: unknown[] = [];
  provider.generateReports = async (map) => {
    const { s, f, b } = map.fileCoverageFor("branch.ts");
    results.push({ s, f, b });
  };
  for (const index of [0, 1]) {
    const invalid = withCounts(index, ["x"]);
    await provider.mergeReports([valid, invalid]);
    await provider.mergeReports([invalid, valid]);
  }
  const statement = { s: { 0: null }, f: { 0: 6 }, b: { 0: [2, 0] } };
  const fn = { s: { 0: 4 }, f: { 0: null }, b: { 0: [2, 0] } };
  expect(results).toEqual([statement, statement, fn, fn]);
});

it("drops unmatched trailing locations when both indexed shards have short hit tables", async () => {
  const { provider } = await packedCoverage();
  const encode = (value: unknown) =>
    zstdCompressSync(JSON.stringify(value)).toString("base64");
  const paths = ["empty.ts", "partial.ts"];
  const empty = [[], []];
  const locations = encode([paths, [[101], [101, 101]], empty, empty]);
  const counters = encode([
    hash("sha256", JSON.stringify(paths)),
    [0, 1],
    [
      [[], [], []],
      [[3], [], []],
    ],
  ]);
  const report = `v20:${locations}:${counters}`;
  provider.generateReports = async (map) => {
    expect(map.fileCoverageFor("empty.ts").statementMap).toEqual({});
    const partial = map.fileCoverageFor("partial.ts");
    expect(Object.keys(partial.statementMap)).toEqual(["0"]);
    expect(partial.getLineCoverage()).toEqual({ 1: 6 });
  };
  await provider.mergeReports([report, report]);
});

it("shares merged line hits and threshold summaries only during read-only reporting", async () => {
  const { provider, combined: valid } = await packedCoverage();
  const files = fileURLToPath(
    new URL("../../../scripts/ci/coverage-files-reporter.mjs", import.meta.url),
  );
  const reporters = [["text"], [files], ["text-summary"]];
  Object.assign(provider, { resolveOptions: () => ({ reporter: reporters }) });
  const failure = new Error("report failed");
  const retained: Array<() => number | undefined> = [];
  provider.generateReports = async function (map) {
    const file = map.fileCoverageFor("branch.ts");
    const lines = file.getLineCoverage();
    expect(lines[1]).toBe(4);
    expect(file.getLineCoverage()).toBe(lines);
    const summary = file.toSummary();
    expect(summary.branches).toMatchObject({ covered: 1, total: 2 });
    const threshold = this.createCoverageMap();
    threshold.addFileCoverage(file);
    const copy = threshold.fileCoverageFor(file.path);
    expect(copy.toSummary()).toBe(summary);
    const empty = map.fileCoverageFor("empty.json");
    const htmlSummary = empty.toSummary();
    htmlSummary.branches.pct = 0;
    threshold.addFileCoverage(empty);
    expect(threshold.fileCoverageFor(empty.path).toSummary().branches.pct).toBe(
      100,
    );
    const other = this.createCoverageMap();
    other.addFileCoverage({ ...file.toJSON(), s: { 0: 0 } });
    expect(other.getCoverageSummary().statements.covered).toBe(0);
    retained.push(() => {
      file.resetHits();
      expect(file.toSummary().branches.covered).toBe(0);
      expect(copy.toSummary().branches.covered).toBe(0);
      return file.getLineCoverage()[1];
    });
    if (retained.length === 2) throw failure;
  };
  await provider.mergeReports([valid, valid]);
  await expect(provider.mergeReports([valid, valid])).rejects.toBe(failure);
  expect(retained.map((read) => read())).toEqual([0, 0]);

  reporters.push(["custom"]);
  provider.generateReports = async (map) => {
    const file = map.fileCoverageFor("branch.ts");
    expect(file.getLineCoverage()[1]).toBe(2);
    expect(file.toSummary().statements.covered).toBe(1);
    file.resetHits();
    expect(file.getLineCoverage()[1]).toBe(0);
    expect(file.toSummary().statements.covered).toBe(0);
  };
  await provider.mergeReports([valid]);
});
