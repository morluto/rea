import { zstdCompressSync } from "node:zlib";

import { ReportersMap } from "vitest/node";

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
    const records = JSON.stringify(maps) + "\n" + JSON.stringify(counters);
    super.onCoverage("v2:" + zstdCompressSync(records).toString("base64"));
  }
}
