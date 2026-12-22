import { constants, zstdCompressSync } from "node:zlib";

import { ReportersMap } from "vitest/node";
import { packRanges } from "./coverage-ranges.mjs";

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

function denseTables(statements, functions, branches) {
  const s = denseValues(statements);
  const f = denseValues(functions);
  const b = denseValues(branches);
  return s && f && b ? [s, f, b] : undefined;
}

function packLocations(map) {
  if (typeof map.path !== "string" || Object.keys(map).length !== 4) return map;
  const tables = denseTables(map.statementMap, map.fnMap, map.branchMap);
  return tables && packRanges(tables) ? [map.path, ...tables] : map;
}

export default class CoverageBlobReporter extends ReportersMap.blob {
  onCoverage(coverage) {
    const files = coverage.toJSON();
    const counters = Object.create(null);
    const locations = Object.create(null);
    for (const name of Object.keys(files)) {
      const { s, f, b, meta: _builderState, ...map } = files[name].toJSON();
      counters[name] = denseTables(s, f, b) ?? { s, f, b };
      locations[name] = packLocations(map);
    }
    const maps = Object.fromEntries(
      Object.keys(locations)
        .sort()
        .map((name) => [name, locations[name]]),
    );
    super.onCoverage(`v7:${encode(maps)}:${encode(counters)}`);
  }
}
