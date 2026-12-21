import { constants } from "node:buffer";
import { zstdDecompressSync } from "node:zlib";

import v8 from "@vitest/coverage-v8";
import { BaseCoverageProvider } from "vitest/node";

function createCoverageDecoder() {
  let previous;
  return (report) => {
    if (typeof report !== "string") return report;
    const split = report.startsWith("v2:");
    const bytes = zstdDecompressSync(
      Buffer.from(split ? report.slice(3) : report, "base64"),
      {
        maxOutputLength: constants.MAX_STRING_LENGTH,
      },
    );
    if (!split) return JSON.parse(bytes.toString());
    const end = bytes.indexOf("\n");
    if (end < 0) throw new Error("Missing coverage counters");
    const raw = bytes.subarray(0, end);
    if (!previous?.raw.equals(raw)) {
      previous = { raw, maps: JSON.parse(raw.toString()) };
    }
    const files = JSON.parse(bytes.toString("utf8", end + 1));
    const names = Object.keys(files);
    if (
      names.length !== Object.keys(previous.maps).length ||
      names.some((name) => !Object.hasOwn(previous.maps, name))
    )
      throw new Error("Mismatched coverage files");
    for (const name of names) {
      const { meta, ...locations } = previous.maps[name];
      const { s, f, b } = files[name];
      files[name] = { ...locations, s, f, b, meta };
    }
    return files;
  };
}

export default {
  async getProvider() {
    const provider = await v8.getProvider();
    if (!(provider instanceof BaseCoverageProvider))
      throw new Error("Vitest V8 coverage merging is unavailable");
    provider.mergeReports = async (reports) => {
      const coverage = provider.createCoverageMap();
      const decodeCoverage = createCoverageDecoder();
      for (const report of reports) coverage.merge(decodeCoverage(report));
      await provider.generateReports(coverage, true);
    };
    return provider;
  },
};
