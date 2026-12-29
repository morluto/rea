import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  BaseSequencer,
  type TestSpecification,
  type Vitest,
} from "vitest/node";
import { isRecord } from "../src/kernel/isRecord.js";

function testPath(root: string, name: string): string {
  const posixRoot = sep === "/" && root.startsWith("/");
  if (
    posixRoot &&
    !name.startsWith("/") &&
    !name.startsWith(".") &&
    !name.endsWith("/") &&
    !name.includes("//") &&
    !name.includes("/.")
  )
    return name;
  const absolute = resolve(root, name);
  if (posixRoot) {
    const prefix = root + "/";
    if (absolute.startsWith(prefix)) return absolute.slice(prefix.length);
  }
  return relative(root, absolute).replaceAll(sep, "/");
}

export function parseTestDurations(
  contents: string,
  root: string,
): Map<string, number> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.success !== true ||
    !Array.isArray(value.files)
  )
    return undefined;

  const durations = new Map<string, number>();
  const files: readonly unknown[] = value.files;
  for (const file of files) {
    if (!isRecord(file)) continue;
    const { name, durationMs } = file;
    if (
      typeof name !== "string" ||
      typeof durationMs !== "number" ||
      !Number.isFinite(durationMs) ||
      durationMs <= 0
    )
      continue;
    const path = testPath(root, name);
    if (
      path === "" ||
      path === ".." ||
      path.startsWith("../") ||
      isAbsolute(path)
    )
      continue;
    durations.set(path, Math.max(durations.get(path) ?? 0, durationMs));
  }
  return durations.size ? durations : undefined;
}

export async function readTestDurations(
  historyPath: string,
  root: string,
): Promise<Map<string, number> | undefined> {
  try {
    return parseTestDurations(await readFile(historyPath, "utf8"), root);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

function medianDuration(values: number[]): number {
  if (values.length === 3) {
    const lower = Math.min(values[0]!, values[1]!);
    const upper = Math.max(values[0]!, values[1]!);
    return Math.max(lower, Math.min(upper, values[2]!));
  }
  values.sort((left, right) => left - right);
  const lower = values[Math.floor((values.length - 1) / 2)]!;
  return lower + (values[Math.floor(values.length / 2)]! - lower) / 2;
}

export async function readTestHistory(
  directory: string,
  root: string,
): Promise<Map<string, number> | undefined> {
  const reports = await Promise.all(
    ["", "previous-2", "previous-3"].map((slot) =>
      readTestDurations(join(directory, slot, "test-results.json"), root),
    ),
  );
  const available = reports.filter((report) => report !== undefined);
  if (available.length < 2) return available[0];

  const samples = new Map<string, number[]>();
  for (const report of available) {
    for (const [path, duration] of report) {
      const values = samples.get(path);
      if (values) values.push(duration);
      else samples.set(path, [duration]);
    }
  }
  const durations = new Map<string, number>();
  for (const [path, values] of samples)
    durations.set(path, medianDuration(values));
  return durations;
}

type TimedItem<T> = {
  item: T;
  key: string;
  duration: number | undefined;
  laneWidth?: number;
  groupOrder?: number;
};

type Phase = { lanes: number[]; shortestIndex: number; longestMs: number };

const laneWidthOf = <T>(entry: TimedItem<T>): number => {
  const laneWidth = entry.laneWidth ?? 1;
  if (!Number.isInteger(laneWidth) || laneWidth < 1)
    throw new RangeError("laneWidth must be a positive integer");
  return laneWidth;
};

const groupOrderOf = <T>(entry: TimedItem<T>): number => {
  const groupOrder = entry.groupOrder ?? 0;
  if (!Number.isInteger(groupOrder) || groupOrder < 0)
    throw new RangeError("groupOrder must be a non-negative integer");
  return groupOrder;
};

const durationOf = <T>(entry: TimedItem<T>, unknownMs: number): number => {
  const duration = entry.duration ?? unknownMs;
  if (!Number.isFinite(duration) || duration <= 0)
    throw new RangeError("duration must be positive");
  return duration;
};

function phaseFor(
  phases: ReadonlyMap<number, Phase>,
  group: number,
  width: number,
) {
  const phase = phases.get(group);
  if (phase && phase.lanes.length !== width)
    throw new RangeError("one sequence group must keep a single lane width");
  return phase;
}

function wallOf(
  phases: ReadonlyMap<number, Phase>,
  target?: Phase,
  duration = 0,
) {
  let wall = 0;
  for (const phase of phases.values()) {
    wall +=
      phase === target
        ? Math.max(
            phase.longestMs,
            phase.lanes[phase.shortestIndex]! + duration,
          )
        : phase.longestMs;
  }
  return target ? wall : wall + duration;
}

function place(
  phases: Map<number, Phase>,
  group: number,
  width: number,
  duration: number,
) {
  let phase = phaseFor(phases, group, width);
  if (!phase) {
    phase = {
      lanes: Array.from({ length: width }, () => 0),
      shortestIndex: 0,
      longestMs: 0,
    };
    phases.set(group, phase);
  }
  const { lanes, shortestIndex } = phase;
  const finish = lanes[shortestIndex]! + duration;
  lanes[shortestIndex] = finish;
  phase.longestMs = Math.max(phase.longestMs, finish);
  let next = 0;
  for (let index = 1; index < lanes.length; index += 1)
    if (lanes[index]! < lanes[next]!) next = index;
  phase.shortestIndex = next;
}

export function scheduleWall<T>(
  items: readonly TimedItem<T>[],
  unknownMs: number,
): number {
  const ordered = items.toSorted(
    (left, right) =>
      durationOf(right, unknownMs) - durationOf(left, unknownMs) ||
      (left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
  );
  const phases = new Map<number, Phase>();
  for (const entry of ordered) {
    const duration = durationOf(entry, unknownMs);
    place(phases, groupOrderOf(entry), laneWidthOf(entry), duration);
  }
  return wallOf(phases);
}

export function allocateByDuration<T>(
  items: readonly TimedItem<T>[],
  shardCount: number,
): T[][] | undefined {
  if (!Number.isInteger(shardCount) || shardCount < 1)
    throw new RangeError("shardCount must be a positive integer");
  const known = items.flatMap(({ duration }) =>
    duration === undefined ? [] : [duration],
  );
  if (!known.length) return undefined;
  const median = medianDuration(known);
  const ordered = items.toSorted(
    (left, right) =>
      durationOf(right, median) - durationOf(left, median) ||
      (left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
  );
  return choosePacking(ordered, shardCount, median).map(({ items }) => items);
}

function choosePacking<T>(
  ordered: readonly TimedItem<T>[],
  shardCount: number,
  median: number,
) {
  const baseline = packShards(ordered, shardCount, median);
  const serial = ordered.filter((entry) => laneWidthOf(entry) === 1);
  if (
    serial.length === 0 ||
    serial.length === ordered.length ||
    shardCount === 1
  )
    return baseline;
  const parallel = ordered.filter((entry) => laneWidthOf(entry) > 1);
  const alternative = packShards([...serial, ...parallel], shardCount, median);
  const slowest = (shards: typeof baseline) =>
    shards.reduce((wall, shard) => Math.max(wall, wallOf(shard.phases)), 0);
  return slowest(alternative) < slowest(baseline) ? alternative : baseline;
}

function packShards<T>(
  ordered: readonly TimedItem<T>[],
  shardCount: number,
  median: number,
) {
  const shards = Array.from({ length: shardCount }, () => ({
    phases: new Map<number, Phase>(),
    items: [] as T[],
  }));
  for (const entry of ordered) {
    const duration = durationOf(entry, median);
    const group = groupOrderOf(entry);
    const width = laneWidthOf(entry);
    let chosen = shards[0]!;
    let chosenWall = Infinity;
    for (const candidate of shards) {
      const target = phaseFor(candidate.phases, group, width);
      const wall = wallOf(candidate.phases, target, duration);
      if (
        wall < chosenWall ||
        (wall === chosenWall && candidate.items.length < chosen.items.length)
      ) {
        chosen = candidate;
        chosenWall = wall;
      }
    }
    place(chosen.phases, group, width, duration);
    chosen.items.push(entry.item);
  }
  return shards;
}

export class WindowsCuratedSequencer extends BaseSequencer {
  override async sort(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const ordered = await super.sort(files);
    return ordered.sort(
      (left, right) =>
        left.project.config.sequence.groupOrder -
          right.project.config.sequence.groupOrder ||
        Number(right.project.config.isolate) -
          Number(left.project.config.isolate),
    );
  }
}

const parallelDurationsByRun = new WeakMap<
  Vitest,
  WeakMap<TestSpecification, number>
>();

export class CiTestSequencer extends BaseSequencer {
  override async sort(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const ordered = await super.sort(files);
    const durations = parallelDurationsByRun.get(this.ctx);
    if (!durations) return ordered;
    const priority = (file: TestSpecification) =>
      durations.get(file) ?? Number.MAX_VALUE;
    const projects = new Map(ordered.map((file, i) => [file.project, i]));
    return ordered.sort(
      (a, b) =>
        projects.get(a.project)! - projects.get(b.project)! ||
        priority(b) - priority(a),
    );
  }

  override async shard(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) {
      parallelDurationsByRun.delete(this.ctx);
      return super.shard(files);
    }

    const assignment = process.env.REA_CI_SHARD_TESTS;
    delete process.env.REA_CI_SHARD_TESTS;
    if (assignment) {
      const byPath = new Map(
        files.map((file) => [
          testPath(this.ctx.config.root, file.moduleId),
          file,
        ]),
      );
      if (byPath.size !== files.length)
        throw new Error("Ambiguous test inventory for this shard");
      const selected = assignment.split("\n").map((path) => {
        const file = byPath.get(path);
        if (!file) throw new Error("Missing assigned test: " + path);
        byPath.delete(path);
        return file;
      });
      this.timedFiles(selected, await this.readHistory());
      return selected;
    }

    const shards = this.planShards(
      files,
      shard.count,
      await this.readHistory(),
    );
    return shards?.[shard.index - 1] ?? super.shard(files);
  }

  async readHistory() {
    const directory = process.env.REA_CI_TEST_HISTORY_DIRECTORY;
    if (!directory) return;
    return readTestHistory(directory, this.ctx.config.root);
  }

  planShards(
    files: TestSpecification[],
    count: number,
    durations: ReadonlyMap<string, number> | undefined,
  ) {
    const weighted = this.timedFiles(files, durations);
    return weighted && allocateByDuration(weighted, count);
  }

  private timedFiles(
    files: TestSpecification[],
    durations: ReadonlyMap<string, number> | undefined,
  ) {
    parallelDurationsByRun.delete(this.ctx);
    if (!durations) return undefined;
    const root = this.ctx.config.root;

    const parallelDurations = new WeakMap<TestSpecification, number>();
    const weighted = files.map((item) => {
      const path = testPath(root, item.moduleId);
      const projectWorkers = item.project.config.maxWorkers;
      const laneWidth =
        typeof projectWorkers === "number" &&
        Number.isInteger(projectWorkers) &&
        projectWorkers >= 1
          ? projectWorkers
          : 1;
      const duration = durations.get(path);
      if (laneWidth > 1 && duration !== undefined)
        parallelDurations.set(item, duration);
      return {
        item,
        key: path + "\0" + item.project.name + "\0" + item.pool,
        duration,
        laneWidth,
        groupOrder: item.project.config.sequence.groupOrder,
      };
    });
    if (weighted.some(({ duration }) => duration !== undefined))
      parallelDurationsByRun.set(this.ctx, parallelDurations);
    return weighted;
  }
}
