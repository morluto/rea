import { constants, zstdCompressSync } from "node:zlib";

import { ReportersMap } from "vitest/node";

function encode(value) {
  return zstdCompressSync(JSON.stringify(value), {
    params: { [constants.ZSTD_c_compressionLevel]: 1 },
  }).toString("base64");
}

function denseValues(counts) {
  if (!counts || typeof counts !== "object" || Array.isArray(counts)) return;
  const values = [];
  for (const key of Object.keys(counts)) {
    if (key !== String(values.length) || counts[key] === undefined) return;
    values.push(counts[key]);
  }
  return values;
}

export default class CoverageBlobReporter extends ReportersMap.blob {
  onCoverage(coverage) {
    const files = coverage.toJSON();
    const counters = Object.create(null);
    const locations = Object.create(null);
    for (const name of Object.keys(files)) {
      const { s, f, b, meta: _builderState, ...map } = files[name].toJSON();
      const statements = denseValues(s);
      const functions = denseValues(f);
      const branches = denseValues(b);
      counters[name] =
        statements && functions && branches
          ? [statements, functions, branches]
          : { s, f, b };
      locations[name] = map;
    }
    const maps = Object.fromEntries(
      Object.keys(locations)
        .sort()
        .map((name) => [name, locations[name]]),
    );
    super.onCoverage(`v4:${encode(maps)}:${encode(counters)}`);
  }
}
