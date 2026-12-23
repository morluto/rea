import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { expect, it } from "vitest";

it("rejects non-numeric branch counts in packed coverage rows", async () => {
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
    statementMap: {},
    s: {},
    fnMap: {},
    f: {},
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
  const encoded = JSON.parse(
    zstdDecompressSync(Buffer.from(counters!, "base64")).toString(),
  );
  encoded["branch.ts"][2] = [[1, "x"]];
  const report = `${version}:${locations}:${zstdCompressSync(JSON.stringify(encoded)).toString("base64")}`;
  await expect(provider.mergeReports([report])).rejects.toThrow(
    "Invalid coverage counters",
  );
});
