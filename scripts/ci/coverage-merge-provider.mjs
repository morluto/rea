import { constants } from "node:buffer";
import { zstdDecompressSync } from "node:zlib";

import v8 from "@vitest/coverage-v8";
import { BaseCoverageProvider } from "vitest/node";

const hitMaps = [
  ["s", "statementMap"],
  ["f", "fnMap"],
  ["b", "branchMap"],
];

function matchingCounts(left, right, branch) {
  if (!branch) return Number.isSafeInteger(left) && Number.isSafeInteger(right);
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every(Number.isSafeInteger) &&
    right.every(Number.isSafeInteger)
  );
}

function hasCanonicalLocations(hits, map, keys) {
  if (Array.isArray(map) || Object.keys(map).length !== keys.length)
    return false;
  const ranges = new Set();
  const names = new Set();
  for (const [index, id] of keys.entries()) {
    if (id !== String(index)) return false;
    const entry = map[id];
    let range = entry;
    if (hits === "f") {
      if (typeof entry.name !== "string" || names.has(entry.name)) return false;
      names.add(entry.name);
      range = entry.loc;
    } else if (hits === "b") {
      range = entry.locations?.[0];
    }
    const { start, end } = range ?? {};
    if (
      !Number.isSafeInteger(start?.line) ||
      !Number.isSafeInteger(start?.column) ||
      !Number.isSafeInteger(end?.line) ||
      (end.column !== null && !Number.isSafeInteger(end.column))
    )
      return false;
    const key = `${start.line}:${start.column}-${end.line}:${end.column}`;
    if (ranges.has(key)) return false;
    ranges.add(key);
  }
  return true;
}

function canAddHits(merged, file, firstPair) {
  if (!merged || merged.all || file.all || merged.bT || file.bT) return false;
  for (const [hits, locations] of hitMaps) {
    const next = file[hits];
    if (!next || typeof next !== "object") return false;
    const keys = Object.keys(next);
    if (keys.length !== Object.keys(merged[hits]).length) return false;
    for (const key of keys) {
      if (
        !file[locations][key] ||
        merged[locations][key] !== file[locations][key] ||
        !matchingCounts(merged[hits][key], next[key], hits === "b")
      )
        return false;
    }
    if (
      firstPair &&
      (merged[locations] !== file[locations] ||
        Array.isArray(merged[hits]) ||
        Array.isArray(next) ||
        !hasCanonicalLocations(hits, file[locations], keys))
    )
      return false;
  }
  return true;
}

function addHits(merged, file) {
  for (const key of Object.keys(file.s)) merged.s[key] += file.s[key];
  for (const key of Object.keys(file.f)) merged.f[key] += file.f[key];
  for (const [key, counts] of Object.entries(file.b)) {
    for (let i = 0; i < counts.length; i++) merged.b[key][i] += counts[i];
  }
}

function decode(encoded, maxOutputLength = constants.MAX_STRING_LENGTH) {
  return zstdDecompressSync(Buffer.from(encoded, "base64"), {
    maxOutputLength,
  });
}

function createCoverageMerger(coverage) {
  let previous;
  return (report) => {
    if (typeof report !== "string") return coverage.merge(report);
    let files;
    if (report.startsWith("v3:")) {
      const end = report.indexOf(":", 3);
      if (end < 0) throw new Error("Missing coverage counters");
      const encoded = report.slice(3, end);
      if (encoded !== previous?.encoded) {
        const raw = decode(encoded);
        previous = {
          encoded,
          maps: JSON.parse(raw.toString()),
          remaining: constants.MAX_STRING_LENGTH - raw.length - 1,
          merged: 0,
        };
      }
      files = JSON.parse(
        decode(report.slice(end + 1), previous.remaining).toString(),
      );
    } else if (report.startsWith("v2:")) {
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
    const names = Object.keys(files);
    if (
      names.length !== Object.keys(previous.maps).length ||
      names.some((name) => !Object.hasOwn(previous.maps, name))
    )
      throw new Error("Mismatched coverage files");
    const targets =
      previous.merged > 0 &&
      names.every((name) => previous.maps[name].path === name)
        ? coverage.toJSON()
        : undefined;
    const pending = Object.create(null);
    for (const name of names) {
      const { meta, ...locations } = previous.maps[name];
      const { s, f, b } = files[name];
      const file = { ...locations, s, f, b, meta };
      const target = targets?.[name]?.toJSON();
      if (canAddHits(target, file, previous.merged === 1))
        addHits(target, file);
      else pending[name] = file;
    }
    coverage.merge(pending);
    previous.merged++;
  };
}

export default {
  async getProvider() {
    const provider = await v8.getProvider();
    if (!(provider instanceof BaseCoverageProvider))
      throw new Error("Vitest V8 coverage merging is unavailable");
    provider.mergeReports = async (reports) => {
      const coverage = provider.createCoverageMap();
      const mergeReport = createCoverageMerger(coverage);
      for (const report of reports) mergeReport(report);
      await provider.generateReports(coverage, true);
    };
    return provider;
  },
};
