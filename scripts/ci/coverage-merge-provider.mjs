import { constants } from "node:buffer";
import { zstdDecompressSync } from "node:zlib";

import v8 from "@vitest/coverage-v8";
import { BaseCoverageProvider } from "vitest/node";

/** @param {unknown} report */
function decodeCoverage(report) {
  if (typeof report !== "string") return report;
  const bytes = zstdDecompressSync(Buffer.from(report, "base64"), {
    maxOutputLength: constants.MAX_STRING_LENGTH,
  });
  return JSON.parse(bytes.toString());
}

export default {
  async getProvider() {
    const provider = await v8.getProvider();
    if (!(provider instanceof BaseCoverageProvider))
      throw new Error("Vitest V8 coverage merging is unavailable");
    provider.mergeReports = async (reports) => {
      const coverage = provider.createCoverageMap();
      for (const report of reports) coverage.merge(decodeCoverage(report));
      await provider.generateReports(coverage, true);
    };
    return provider;
  },
};
