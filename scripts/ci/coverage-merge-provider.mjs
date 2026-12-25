import { constants } from "node:buffer";
import { hash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";

import v8 from "@vitest/coverage-v8";
import { BaseCoverageProvider } from "vitest/node";

const { hasDenseIds, unpackRanges } = createRequire(import.meta.url)(
  "./coverage-ranges.mjs",
);

const hitMaps = [
  ["s", "statementMap"],
  ["f", "fnMap"],
  ["b", "branchMap"],
];

function matchingBranchCounts(left, right) {
  if (
    !Array.isArray(left) ||
    !Array.isArray(right) ||
    left.length !== right.length
  )
    return false;
  for (let i = 0; i < left.length; i++) {
    if (
      (!Number.isSafeInteger(left[i]) && i in left) ||
      (!Number.isSafeInteger(right[i]) && i in right)
    )
      return false;
  }
  return true;
}

function recordRange(range, seen) {
  const { start, end } = range ?? {};
  if (
    !Number.isSafeInteger(start?.line) ||
    !Number.isSafeInteger(start?.column) ||
    !Number.isSafeInteger(end?.line) ||
    (end.column !== null && !Number.isSafeInteger(end.column))
  )
    return false;
  let first = seen.last;
  if (seen.byLine) {
    first = seen.byLine.get(start.line);
    if (!first) {
      seen.byLine.set(start.line, range);
      return true;
    }
  } else if (!first || start.line > first.start.line) {
    seen.last = range;
    return true;
  } else if (start.line < first.start.line) {
    return undefined;
  }
  if (
    first.start.column === start.column &&
    first.end.line === end.line &&
    first.end.column === end.column
  )
    return false;
  const key = `${start.line}:${start.column}-${end.line}:${end.column}`;
  if (seen.additionalRanges.has(key)) return false;
  seen.additionalRanges.add(key);
  return true;
}

function counterId(table, index) {
  return table.sparse?.[index] ?? index;
}

function hasCanonicalLocations(hits, map, { size, sparse }) {
  if (sparse || Array.isArray(map) || Object.keys(map).length !== size)
    return false;
  return (
    checkLocations(hits, map, size) ??
    checkLocations(hits, map, size, new Map())
  );
}

function checkLocations(hits, map, size, byLine) {
  const seen = { last: undefined, byLine, additionalRanges: new Set() };
  const names = new Set();
  for (let id = 0; id < size; id++) {
    const entry = map[id];
    let range = entry;
    if (hits === "f") {
      if (typeof entry.name !== "string" || names.has(entry.name)) return false;
      names.add(entry.name);
      range = entry.loc;
    } else if (hits === "b") {
      range = entry.locations?.[0];
    }
    const valid = recordRange(range, seen);
    if (valid !== true) return valid;
  }
  return true;
}

function alignedIds(merged, map, counters, { firstPair, packed, counterIds }) {
  const ids = {};
  for (const [hits, locations] of hitMaps) {
    const next = counters[hits];
    if (!next || typeof next !== "object") return;
    const current = merged[hits];
    const previousLocations = merged[locations];
    const nextLocations = map[locations];
    const table = counterIds(
      current,
      previousLocations,
      nextLocations,
      packed ? next.length : Object.keys(next).length,
    );
    if (!table) return;
    ids[hits] = table;
    if (hits === "b") {
      for (let i = 0; i < table.size; i++) {
        const key = counterId(table, i);
        if (!matchingBranchCounts(current[key], next[key])) return;
      }
    } else {
      for (let i = 0; i < table.size; i++) {
        const key = counterId(table, i);
        if (
          !Number.isSafeInteger(current[key]) ||
          !Number.isSafeInteger(next[key])
        )
          return;
      }
    }
    if (
      firstPair &&
      (previousLocations !== nextLocations ||
        Array.isArray(current) ||
        (!packed && Array.isArray(next)) ||
        !hasCanonicalLocations(hits, nextLocations, table))
    )
      return;
  }
  return ids;
}

function addCounts(target, source, ids) {
  for (let i = 0; i < ids.size; i++) {
    const key = counterId(ids, i);
    target[key] += source[key];
  }
}

function addHits(merged, file, ids) {
  addCounts(merged.s, file.s, ids.s);
  addCounts(merged.f, file.f, ids.f);
  for (let j = 0; j < ids.b.size; j++) {
    const key = counterId(ids.b, j);
    const counts = file.b[key];
    const target = merged.b[key];
    for (let i = 0; i < counts.length; i++) target[i] += counts[i];
  }
}

function decode(encoded, maxOutputLength = constants.MAX_STRING_LENGTH) {
  return zstdDecompressSync(Buffer.from(encoded, "base64"), {
    maxOutputLength,
    chunkSize: 128 * 1024,
  });
}

function expand(values) {
  const counts = {};
  for (let i = 0; i < values.length; i++) counts[i] = values[i];
  return counts;
}

function unpackColumns(columns) {
  if (
    !Array.isArray(columns) ||
    columns.length !== 4 ||
    !columns.every(
      (column) => Array.isArray(column) && column.length === columns[0].length,
    )
  )
    throw new Error("Invalid coverage locations");
  const [names, statements, functions, branches] = columns;
  const maps = Object.create(null);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (typeof name !== "string" || Object.hasOwn(maps, name))
      throw new Error("Invalid coverage locations");
    maps[name] = [statements[i], functions[i], branches[i]];
  }
  return maps;
}

function decodeLocations(raw, packed) {
  let maps = JSON.parse(raw.toString());
  if (packed === "columns") {
    maps = unpackColumns(maps);
    packed = "binary-span";
  }
  if (!packed) return maps;
  const keyed =
    packed === "keyed" || packed === "implicit-if" || packed === "binary-span";
  const format = packed === "keyed" ? "pairs" : packed;
  for (const name of Object.keys(maps)) {
    const map = maps[name];
    if (!Array.isArray(map)) continue;
    const path = keyed && map.length === 3 ? name : map.shift();
    if (
      map.length !== 3 ||
      typeof path !== "string" ||
      !map.every(Array.isArray) ||
      (format !== "tables" && !unpackRanges(map, format))
    )
      throw new Error("Invalid coverage locations");
    const [statements, functions, branches] = map;
    maps[name] = {
      path,
      statementMap: expand(statements),
      fnMap: expand(functions),
      branchMap: expand(branches),
    };
  }
  return maps;
}

function unpackBranchHits(values, branchPairs, reuse) {
  let written = 0;
  for (let i = 0; i < values.length; i++) {
    const left = values[i];
    if (Array.isArray(left)) {
      if (left.some((value) => !Number.isSafeInteger(value)))
        throw new Error("Invalid coverage counters");
      values[written++] = left;
      continue;
    }
    const right = values[++i];
    if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right))
      throw new Error("Invalid coverage counters");
    let pair = branchPairs[written];
    if (pair) {
      pair[0] = left;
      pair[1] = right;
    } else {
      pair = [left, right];
      if (reuse) branchPairs[written] = pair;
    }
    values[written++] = pair;
  }
  values.length = written;
}

function mergeFile(
  target,
  map,
  counts,
  { compact, pairs, firstPair, counterIds, branchPairs, expandCounts },
) {
  const packed = compact && Array.isArray(counts);
  if (packed && (counts.length !== 3 || !counts.every(Array.isArray)))
    throw new Error("Invalid coverage counters");
  const hits = packed ? { s: counts[0], f: counts[1], b: counts[2] } : counts;
  if (packed && pairs) unpackBranchHits(hits.b, branchPairs, !!target);
  if (target && !target.all && !map.all && !target.bT && !map.bT) {
    const ids = alignedIds(target, map, hits, {
      firstPair,
      packed,
      counterIds,
    });
    if (ids) {
      addHits(target, hits, ids);
      return;
    }
  }
  if (packed && pairs) branchPairs.length = 0;
  const { meta, ...locations } = map;
  const { s, f, b } = hits;
  return packed
    ? {
        ...locations,
        s: expandCounts(s, map.statementMap),
        f: expandCounts(f, map.fnMap),
        b: expandCounts(b, map.branchMap),
        meta,
      }
    : { ...locations, s, f, b, meta };
}

function readLocations(previous, encoded, packedMaps) {
  const comparable =
    previous?.encoded !== undefined && packedMaps === previous.packedMaps;
  if (
    comparable &&
    (encoded === previous.encoded || encoded === previous.alternate)
  )
    return previous;
  const raw = decode(encoded);
  const remaining = constants.MAX_STRING_LENGTH - raw.length - 1;
  if (
    comparable &&
    remaining === previous.remaining &&
    raw.equals(decode(previous.encoded))
  )
    return { ...previous, encoded, alternate: previous.encoded };
  return {
    encoded,
    packedMaps,
    maps: decodeLocations(raw, packedMaps),
    remaining,
    merged: 0,
  };
}

const locationPacking = new Map([
  ["v5:", "tables"],
  ["v6:", "ranges"],
  ["v7:", "deltas"],
  ["v8:", "rows"],
  ["v9:", "short-ranges"],
  ["v10:", "numeric"],
  ["v11:", "omitted"],
  ["v12:", "finite"],
  ["v13:", "anonymous"],
  ["v14:", "pairs"],
  ["v15:", "keyed"],
  ["v16:", "keyed"],
  ["v17:", "implicit-if"],
  ["v18:", "binary-span"],
  ["v19:", "columns"],
  ["v20:", "columns"],
]);

function indexedCounters(data, paths) {
  if (!Array.isArray(data) || data.length !== 3)
    throw new Error("Invalid coverage counters");
  const [digest, order, rows] = data;
  if (
    !Array.isArray(order) ||
    !Array.isArray(rows) ||
    order.length !== paths.length ||
    rows.length !== paths.length
  )
    throw new Error("Mismatched coverage files");
  const seen = new Uint8Array(paths.length);
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    if (!Number.isInteger(id) || seen[id] !== 0)
      throw new Error("Mismatched coverage files");
    seen[id] = 1;
    order[i] = paths[id];
  }
  if (hash("sha256", JSON.stringify(order)) !== digest)
    throw new Error("Mismatched coverage files");
  return { names: order, rows };
}

function counterRows(files, previous, indexed) {
  if (indexed) {
    previous.paths ??= Object.keys(previous.maps).sort();
    return indexedCounters(files, previous.paths);
  }
  const names = Object.keys(files);
  if (
    names.length !== Object.keys(previous.maps).length ||
    names.some((name) => !Object.hasOwn(previous.maps, name))
  )
    throw new Error("Mismatched coverage files");
  return { names, rows: names.map((name) => files[name]) };
}

function createCoverageMerger(coverage, reportCount) {
  const alignmentByTable = new WeakMap();
  const expandCounts = (values, locations) => {
    const counts = expand(values);
    if (locations && values.every((_, i) => locations[i]))
      alignmentByTable.set(counts, { locations, size: values.length });
    return counts;
  };
  const counterIds = (table, current, next, size) => {
    const cached = alignmentByTable.get(table);
    if (cached && current === next && cached.locations === current)
      return cached.size === size ? cached : undefined;
    const keys = Object.keys(table);
    if (keys.length !== size) return;
    const dense = hasDenseIds(keys);
    for (let i = 0; i < keys.length; i++) {
      const key = dense ? i : keys[i];
      if (!next[key] || current[key] !== next[key]) return;
    }
    const alignment = {
      locations: current,
      size,
      sparse: dense ? undefined : keys,
    };
    if (current === next && typeof table === "object")
      alignmentByTable.set(table, alignment);
    return alignment;
  };
  let previous;
  return (report) => {
    if (typeof report !== "string") return coverage.merge(report);
    let files;
    const prefix = report.slice(0, report.indexOf(":") + 1);
    const packedMaps = locationPacking.get(prefix);
    const compact = packedMaps !== undefined || prefix === "v4:";
    if (compact || prefix === "v3:") {
      const end = report.indexOf(":", prefix.length);
      if (end < 0) throw new Error("Missing coverage counters");
      const encoded = report.slice(prefix.length, end);
      previous = readLocations(previous, encoded, packedMaps);
      files = JSON.parse(
        decode(report.slice(end + 1), previous.remaining).toString(),
      );
    } else if (prefix === "v2:") {
      const bytes = decode(report.slice(3));
      const end = bytes.indexOf("\n");
      if (end < 0) throw new Error("Missing coverage counters");
      const raw = bytes.subarray(0, end);
      if (!previous?.raw?.equals(raw)) {
        previous = { raw, maps: JSON.parse(raw.toString()), merged: 0 };
      }
      files = JSON.parse(bytes.toString("utf8", end + 1));
    } else {
      return coverage.merge(JSON.parse(decode(report).toString()));
    }
    const { names, rows } = counterRows(files, previous, prefix === "v20:");
    const targets =
      previous.merged > 0 &&
      names.every((name) => previous.maps[name].path === name)
        ? coverage.toJSON()
        : undefined;
    const pending = Object.create(null);
    const options = {
      compact,
      branchPairs: [],
      expandCounts: reportCount > 1 ? expandCounts : expand,
      pairs: ["v16:", "v17:", "v18:", "v19:", "v20:"].includes(prefix),
      firstPair: previous.merged === 1,
      counterIds,
    };
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const target = targets?.[name]?.toJSON();
      const file = mergeFile(target, previous.maps[name], rows[i], options);
      if (file) pending[name] = file;
    }
    coverage.merge(pending);
    previous.merged++;
  };
}

const readOnlyReporters = new Set([
  "text",
  fileURLToPath(new URL("./coverage-files-reporter.mjs", import.meta.url)),
]);

async function generateReports(provider, coverage) {
  const reporters = provider.resolveOptions()?.reporter;
  if (!reporters?.every(([name]) => readOnlyReporters.has(name)))
    return provider.generateReports(coverage, true);

  const files = Object.values(coverage.toJSON());
  try {
    for (const file of files) {
      const read = file.getLineCoverage;
      let lines;
      file.getLineCoverage = () => (lines ??= read.call(file));
    }
    await provider.generateReports(coverage, true);
  } finally {
    for (const file of files) delete file.getLineCoverage;
  }
}

export default {
  async getProvider() {
    const provider = await v8.getProvider();
    if (!(provider instanceof BaseCoverageProvider))
      throw new Error("Vitest V8 coverage merging is unavailable");
    provider.mergeReports = async (reports) => {
      const coverage = provider.createCoverageMap();
      const mergeReport = createCoverageMerger(coverage, reports.length);
      for (const report of reports) mergeReport(report);
      await generateReports(provider, coverage);
    };
    return provider;
  },
};
