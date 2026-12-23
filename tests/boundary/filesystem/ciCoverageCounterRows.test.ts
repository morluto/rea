import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { expect, it } from "vitest";

type Counters = [unknown[], unknown[], unknown[]];

const packedReport = async (corrupt?: (counters: Counters) => void) => {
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
    path: "counters.ts",
    statementMap: { 0: location },
    s: { 0: 1 },
    fnMap: { 0: { name: "f", decl: location, loc: location, line: 1 } },
    f: { 0: 1 },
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
  const [version, locations, raw] = String(reporter.coverage).split(":");
  const encoded = JSON.parse(
    zstdDecompressSync(Buffer.from(raw!, "base64")).toString(),
  ) as Record<string, Counters>;
  corrupt?.(encoded["counters.ts"]!);
  return {
    provider,
    report: `${version}:${locations}:${zstdCompressSync(JSON.stringify(encoded)).toString("base64")}`,
  };
};

it.each([
  ["statement", (counters: Counters) => (counters[0][0] = "x")],
  ["function", (counters: Counters) => (counters[1][0] = "x")],
])("rejects a non-numeric packed %s counter", async (_, corrupt) => {
  const { provider, report } = await packedReport(corrupt);
  await expect(provider.mergeReports([report])).rejects.toThrow(
    "Invalid coverage counters",
  );
});

it("rejects a non-numeric statement counter beside a merged file", async () => {
  const { provider, report } = await packedReport(
    (counters) => (counters[0][0] = "x"),
  );
  const valid = await packedReport();
  await expect(provider.mergeReports([valid.report, report])).rejects.toThrow(
    "Invalid coverage counters",
  );
});

it("merges numeric packed counters", async () => {
  const { provider, report } = await packedReport();
  await expect(provider.mergeReports([report])).resolves.toBeUndefined();
});
