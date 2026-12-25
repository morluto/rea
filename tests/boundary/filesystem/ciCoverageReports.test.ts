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
  return {
    provider,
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
