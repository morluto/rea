import { constants, zstdCompressSync } from "node:zlib";

import { ReportersMap } from "vitest/node";

function encode(value) {
  return zstdCompressSync(JSON.stringify(value), {
    params: { [constants.ZSTD_c_compressionLevel]: 1 },
  }).toString("base64");
}

export default class CoverageBlobReporter extends ReportersMap.blob {
  onCoverage(coverage) {
    const files = coverage.toJSON();
    const counters = Object.create(null);
    const locations = Object.create(null);
    for (const name of Object.keys(files)) {
      const { s, f, b, ...map } = files[name].toJSON();
      counters[name] = { s, f, b };
      locations[name] = map;
    }
    const maps = Object.fromEntries(
      Object.keys(locations)
        .sort()
        .map((name) => [name, locations[name]]),
    );
    super.onCoverage(`v3:${encode(maps)}:${encode(counters)}`);
  }
}
