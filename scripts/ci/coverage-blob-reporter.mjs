import { constants, zstdCompressSync } from "node:zlib";
import { hash } from "node:crypto";

import { ReportersMap } from "vitest/node";
import { hasDenseIds, packRanges } from "./coverage-ranges.mjs";

function encode(value, level, params) {
  return zstdCompressSync(JSON.stringify(value), {
    params: {
      [constants.ZSTD_c_compressionLevel]: level,
      [constants.ZSTD_c_minMatch]: 6,
      ...params,
    },
  }).toString("base64");
}

function denseValues(counts) {
  if (!counts || typeof counts !== "object" || Array.isArray(counts)) return;
  const values = Object.keys(counts);
  if (!hasDenseIds(values)) return;
  for (let i = 0; i < values.length; i++) {
    const value = counts[i];
    if (value === undefined) return;
    values[i] = value;
  }
  return values;
}

function denseTables(statements, functions, branches) {
  const s = denseValues(statements);
  const f = denseValues(functions);
  const b = denseValues(branches);
  return s && f && b ? [s, f, b] : undefined;
}

function packCounters(s, f, b) {
  const tables = denseTables(s, f, b);
  if (!tables) return { s, f, b };
  const branches = [];
  for (const row of tables[2]) {
    if (!Array.isArray(row)) return { s, f, b };
    if (row.length !== 2) {
      branches.push(row);
      continue;
    }
    const [left, right] = row;
    if (Number.isSafeInteger(left) && Number.isSafeInteger(right))
      branches.push(left, right);
    else branches.push([left, right]);
  }
  tables[2] = branches;
  return tables;
}

function packLocations(name, map) {
  if (typeof map.path !== "string" || Object.keys(map).length !== 4) return map;
  const tables = denseTables(map.statementMap, map.fnMap, map.branchMap);
  if (!tables || !packRanges(tables)) return map;
  return map.path === name ? tables : [map.path, ...tables];
}

function encodeCoverage(locations, counters) {
  const files = Object.keys(counters);
  const names = files.toSorted();
  const rows = names.map((name) => locations[name]);
  if (
    rows.length > 1 &&
    rows.every((row) => Array.isArray(row) && row.length === 3)
  ) {
    const columns = [names, ...[0, 1, 2].map((i) => rows.map((row) => row[i]))];
    const ids = new Map(names.map((name, i) => [name, i]));
    const hits = [
      hash("sha256", JSON.stringify(files)),
      files.map((name) => ids.get(name)),
      files.map((name) => counters[name]),
    ];
    const locationParams = {
      [constants.ZSTD_c_searchLog]: 5,
      [constants.ZSTD_c_hashLog]: 19,
      [constants.ZSTD_c_nbWorkers]: 2,
      [constants.ZSTD_c_jobSize]: 2 * 1024 * 1024,
      [constants.ZSTD_c_overlapLog]: 5,
    };
    const counterParams = { [constants.ZSTD_c_hashLog]: 12 };
    return `v20:${encode(columns, 7, locationParams)}:${encode(hits, 7, counterParams)}`;
  }
  const maps = Object.fromEntries(names.map((name, i) => [name, rows[i]]));
  return `v18:${encode(maps, 9)}:${encode(counters, 9)}`;
}

function blobProjects(projects) {
  const servers = new Set();
  return projects.map((project) => {
    if (servers.has(project.vite))
      return Object.create(project, { vite: { value: { environments: {} } } });
    servers.add(project.vite);
    return project;
  });
}

function reportModules(modules) {
  const copies = new Map();
  const empty = { annotations: [], artifacts: [], benchmarks: [] };
  const fields = Object.keys(empty);
  function copy(task) {
    if (copies.has(task)) return copies.get(task);
    const row = { ...task };
    copies.set(task, row);
    if (task.file) row.file = copy(task.file);
    if (task.suite) row.suite = copy(task.suite);
    if (task.type === "suite") row.tasks = task.tasks.map(copy);
    else
      for (const field of fields) {
        if (Array.isArray(task[field]) && task[field].length === 0)
          row[field] = empty[field];
      }
    return row;
  }
  return modules.map((module) =>
    Object.create(module, { task: { value: copy(module.task) } }),
  );
}

export default class CoverageBlobReporter extends ReportersMap.blob {
  onInit(ctx) {
    super.onInit(
      Object.create(ctx, {
        projects: { get: () => blobProjects(ctx.projects) },
      }),
    );
  }
  onTestRunEnd(modules, errors) {
    return super.onTestRunEnd(reportModules(modules), errors);
  }
  onCoverage(coverage) {
    const files = coverage.toJSON();
    const counters = Object.create(null);
    const locations = Object.create(null);
    for (const name of Object.keys(files)) {
      const { s, f, b, meta: _builderState, ...map } = files[name].toJSON();
      counters[name] = packCounters(s, f, b);
      locations[name] = packLocations(name, map);
    }
    super.onCoverage(encodeCoverage(locations, counters));
  }
}
