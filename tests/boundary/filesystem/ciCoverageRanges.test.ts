import { zstdCompressSync } from "node:zlib";

import { expect, it } from "vitest";

it("rejects packed coverage locations without start and end positions", async () => {
  const { default: coverage } =
    await import("../../../scripts/ci/coverage-merge-provider.mjs");
  const provider = await coverage.getProvider();
  provider.generateReports = async () => {};
  const encode = (value: unknown) =>
    zstdCompressSync(JSON.stringify(value)).toString("base64");
  const report = (statements: unknown[], functions: unknown[]) =>
    `v17:${encode({ "file.ts": [statements, functions, []] })}:${encode({ "file.ts": [[], [], []] })}`;
  await expect(provider.mergeReports([report([{}], [])])).rejects.toThrow(
    "Invalid coverage locations",
  );
  await expect(
    provider.mergeReports([report([], [["f", {}, 10004]])]),
  ).rejects.toThrow("Invalid coverage locations");
  await expect(
    provider.mergeReports([report([], [["f", { start: {}, end: {} }, 10004]])]),
  ).resolves.toBeUndefined();
});
