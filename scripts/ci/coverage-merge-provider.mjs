import { constants } from "node:buffer";
import { zstdDecompressSync } from "node:zlib";

import v8 from "@vitest/coverage-v8";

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
    const merge = provider.mergeReports?.bind(provider);
    if (!merge) throw new Error("Vitest V8 coverage merging is unavailable");
    provider.mergeReports = (reports) => merge(reports.map(decodeCoverage));
    return provider;
  },
};
