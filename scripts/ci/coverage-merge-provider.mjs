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

function validBranchCounts(counts) {
  for (let i = 0; i < counts.length; i++) {
    if (!Number.isSafeInteger(counts[i]) && i in counts) return false;
  }
  return true;
}

function matchingBranchCounts(left, right, packed) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    validBranchCounts(left) &&
    (packed || validBranchCounts(right))
  );
}

function compareStarts(left, right) {
  return left.line - right.line || left.column - right.column;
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
  } else {
    const order = first ? compareStarts(start, first.start) : 1;
    if (order < 0) return undefined;
    if (order > 0) {
      seen.last = range;
      return true;
    }
  }
  if (
    first.start.column === start.column &&
    first.end.line === end.line &&
    first.end.column === end.column
  )
    return false;
  const key = `${start.line}:${start.column}-${end.line}:${end.column}`;
  seen.additionalRanges ??= new Set();
  if (seen.additionalRanges.has(key)) return false;
  seen.additionalRanges.add(key);
  return true;
}

function counterId(table, index) {
  return table.sparse?.[index] ?? index;
}

function hasCanonicalLocations(hits, map, { size, sparse, complete }) {
  if (
    sparse ||
    Array.isArray(map) ||
    (!complete && Object.keys(map).length !== size)
  )
    return false;
  return (
    checkLocations(hits, map, size) ??
    checkLocations(hits, map, size, new Map())
  );
}

function checkLocations(hits, map, size, byLine) {
  const seen = { last: undefined, byLine, additionalRanges: undefined };
  let names;
  for (let id = 0; id < size; id++) {
    const entry = map[id];
    let range = entry;
    if (hits === "f") {
      names ??= new Set();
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
        if (!matchingBranchCounts(current[key], next[key], packed)) return;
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

function decode(
  encoded,
  maxOutputLength = constants.MAX_STRING_LENGTH,
  chunkSize = 128 * 1024,
) {
  return zstdDecompressSync(Buffer.from(encoded, "base64"), {
    maxOutputLength,
    chunkSize,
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
  return { maps, names };
}

function decodeLocations(raw, grouped) {
  const decoded = JSON.parse(raw.toString());
  const { maps, names } = grouped
    ? unpackColumns(decoded)
    : { maps: decoded, names: Object.keys(decoded) };
  for (const name of names) {
    const map = maps[name];
    if (!Array.isArray(map)) continue;
    const path = map.length === 3 ? name : map.shift();
    if (
      map.length !== 3 ||
      typeof path !== "string" ||
      !map.every(Array.isArray) ||
      !unpackRanges(map)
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
  return {
    maps,
    names: grouped ? names.sort() : names,
    keyedByPath: grouped || names.every((name) => maps[name]?.path === name),
  };
}

function unpackBranchHits(values, branchPairs, reuse) {
  let written = 0;
  for (let i = 0; i < values.length; i++) {
    const left = values[i];
    if (Array.isArray(left)) {
      if (!validBranchCounts(left))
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
  { firstPair, counterIds, branchPairs, expandCounts },
) {
  const packed = Array.isArray(counts);
  if (packed && (counts.length !== 3 || !counts.every(Array.isArray)))
    throw new Error("Invalid coverage counters");
  const hits = packed ? { s: counts[0], f: counts[1], b: counts[2] } : counts;
  if (packed) unpackBranchHits(hits.b, branchPairs, !!target);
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
  if (packed) branchPairs.length = 0;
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

function readLocations(previous, encoded, grouped) {
  const comparable = grouped === previous?.grouped;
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
    grouped,
    ...decodeLocations(raw, grouped),
    remaining,
    merged: 0,
  };
}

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

function counterRows(files, previous) {
  if (previous.grouped) return indexedCounters(files, previous.names);
  const names = Object.keys(files);
  if (
    names.length !== previous.names.length ||
    names.some((name) => !Object.hasOwn(previous.maps, name))
  )
    throw new Error("Mismatched coverage files");
  return { names, rows: names.map((name) => files[name]) };
}

function createCoverageMerger(coverage, reportCount) {
  let previous;
  const alignmentByTable = new WeakMap();
  const expandCounts = (values, locations) => {
    const counts = expand(values);
    const size = values.length;
    const complete =
      previous.grouped &&
      (size === 0 || Object.hasOwn(locations, size - 1)) &&
      !Object.hasOwn(locations, size);
    if (complete || (locations && values.every((_, i) => locations[i])))
      alignmentByTable.set(counts, { locations, size, complete });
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
  return (report) => {
    if (typeof report !== "string") return coverage.merge(report);
    const [version, encoded, counters] = report.split(":");
    if (version !== "v18" && version !== "v20")
      throw new Error("Unsupported coverage report version");
    if (counters === undefined) throw new Error("Missing coverage counters");
    previous = readLocations(previous, encoded, version === "v20");
    const raw = decode(counters, previous.remaining, 2 * 1024 * 1024);
    const files = JSON.parse(raw.toString());
    const { names, rows } = counterRows(files, previous);
    const targets =
      previous.merged > 0 && previous.keyedByPath
        ? coverage.toJSON()
        : undefined;
    const pending = Object.create(null);
    const options = {
      branchPairs: [],
      expandCounts: reportCount > 1 ? expandCounts : expand,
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
  "text-summary",
  fileURLToPath(new URL("./coverage-files-reporter.mjs", import.meta.url)),
]);

function thresholdMap(provider, originals, cached) {
  const map = provider.createCoverageMap();
  const add = map.addFileCoverage.bind(map);
  map.addFileCoverage = (file) => {
    add(file);
    if (originals[file.path] !== file) return;
    const copy = map.fileCoverageFor(file.path);
    if (copy.toJSON() === file.toJSON()) {
      copy.toSummary = file.toSummary;
      cached.push(copy);
    }
  };
  return map;
}

async function generateReports(provider, coverage) {
  const reporters = provider.resolveOptions()?.reporter;
  if (!reporters?.every(([name]) => readOnlyReporters.has(name)))
    return provider.generateReports(coverage, true);

  const originals = coverage.toJSON();
  const files = Object.values(originals);
  const reporting = Object.create(provider);
  reporting.createCoverageMap = () => thresholdMap(provider, originals, files);
  try {
    for (const file of files) {
      const read = file.getLineCoverage;
      const summarize = file.toSummary;
      let lines;
      let nonemptySummary;
      file.getLineCoverage = () => (lines ??= read.call(file));
      file.toSummary = () => {
        if (nonemptySummary) return nonemptySummary;
        const totals = summarize.call(file);
        if (!totals.isEmpty()) nonemptySummary = totals;
        return totals;
      };
    }
    await reporting.generateReports(coverage, true);
  } finally {
    for (const file of files) {
      delete file.getLineCoverage;
      delete file.toSummary;
    }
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
