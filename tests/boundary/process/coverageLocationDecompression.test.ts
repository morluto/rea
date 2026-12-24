import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { expect, it, vi } from "vitest";

const decompressions = vi.hoisted(() => ({ count: 0 }));

vi.mock("node:zlib", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:zlib")>();
  return {
    ...original,
    zstdDecompressSync: (
      ...args: Parameters<typeof original.zstdDecompressSync>
    ) => {
      decompressions.count++;
      return original.zstdDecompressSync(...args);
    },
  };
});

it("reuses previous coverage location bytes without decompression", async () => {
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const { default: Reporter } =
    await import("../../../scripts/ci/coverage-blob-reporter.mjs");
  const provider = await coverage.getProvider();
  provider.generateReports = async () => {};
  const shard = (line: number) => {
    const map = provider.createCoverageMap();
    for (const [path, fileLine] of [
      ["first.ts", line],
      ["second.ts", 9],
    ] as const)
      map.addFileCoverage({
        path,
        statementMap: {
          0: {
            start: { line: fileLine, column: 0 },
            end: { line: fileLine, column: 101 },
          },
        },
        s: { 0: 1 },
        fnMap: {},
        f: {},
        branchMap: {},
        b: {},
      });
    const reporter = new Reporter({});
    reporter.onCoverage(map);
    const [version, locations, hits] = String(reporter.coverage).split(":");
    return { version, locations, hits };
  };
  const first = shard(1);
  const same = shard(1);
  const moved = shard(2);
  const alternate = zstdCompressSync(
    zstdDecompressSync(Buffer.from(same.locations!, "base64")),
    { params: { [constants.ZSTD_c_checksumFlag]: 1 } },
  ).toString("base64");
  expect(alternate).not.toBe(first.locations);
  decompressions.count = 0;
  await provider.mergeReports([
    `${first.version}:${first.locations}:${first.hits}`,
    `${same.version}:${alternate}:${same.hits}`,
  ]);
  expect(decompressions.count).toBe(4);
  decompressions.count = 0;
  await provider.mergeReports([
    `${first.version}:${first.locations}:${first.hits}`,
    `${moved.version}:${moved.locations}:${moved.hits}`,
  ]);
  expect(decompressions.count).toBe(4);
});
