import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { BaseSequencer, type TestSpecification } from "vitest/node";
import { z } from "zod";

const reportSchema = z.object({
  version: z.literal(1),
  success: z.literal(true),
  files: z.array(z.unknown()),
});
const fileSchema = z.object({
  name: z.string(),
  durationMs: z.number().finite().positive(),
});

function testPath(root: string, name: string): string {
  const absolute = resolve(root, name);
  if (sep === "/" && absolute === root + "/" + name) return name;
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
  const report = reportSchema.safeParse(value);
  if (!report.success) return undefined;

  const durations = new Map<string, number>();
  for (const value of report.data.files) {
    const result = fileSchema.safeParse(value);
    if (!result.success) continue;
    const { name, durationMs } = result.data;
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
  const samples = new Map<string, number[]>();
  for (const report of reports) {
    if (!report) continue;
    for (const [path, duration] of report) {
      const values = samples.get(path);
      if (values) values.push(duration);
      else samples.set(path, [duration]);
    }
  }
  if (!samples.size) return undefined;
  return new Map(
    Array.from(samples, ([path, values]) => [path, medianDuration(values)]),
  );
}

type TimedItem<T> = {
  item: T;
  key: string;
  duration: number | undefined;
  laneWidth?: number;
  groupOrder?: number;
};

type Phase = { laneWidth: number; lanes: number[] };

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

const wallOf = (phases: ReadonlyMap<number, Phase>): number => {
  let wall = 0;
  for (const phase of phases.values())
    wall += phase.lanes.reduce((max, lane) => Math.max(max, lane), 0);
  return wall;
};

const place = <T>(
  phases: ReadonlyMap<number, Phase>,
  entry: TimedItem<T>,
  duration: number,
): Map<number, Phase> => {
  const groupOrder = groupOrderOf(entry);
  const laneWidth = laneWidthOf(entry);
  const existing = phases.get(groupOrder);
  if (existing && existing.laneWidth !== laneWidth)
    throw new RangeError("one sequence group must keep a single lane width");
  const lanes = existing
    ? existing.lanes.slice()
    : Array.from({ length: laneWidth }, () => 0);
  let shortest = 0;
  for (let index = 1; index < lanes.length; index += 1)
    if (lanes[index]! < lanes[shortest]!) shortest = index;
  lanes[shortest] = lanes[shortest]! + duration;
  const next = new Map(phases);
  next.set(groupOrder, { laneWidth, lanes });
  return next;
};

export function scheduleWall<T>(
  items: readonly TimedItem<T>[],
  unknownMs: number,
): number {
  const ordered = items.toSorted(
    (left, right) =>
      durationOf(right, unknownMs) - durationOf(left, unknownMs) ||
      (left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
  );
  return wallOf(
    ordered.reduce(
      (phases, entry) => place(phases, entry, durationOf(entry, unknownMs)),
      new Map<number, Phase>(),
    ),
  );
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

function projectedWall(
  phases: ReadonlyMap<number, Phase>,
  group: number,
  width: number,
  duration: number,
) {
  let wall = 0;
  for (const [order, phase] of phases) {
    let longest = 0;
    let shortest = Infinity;
    for (const lane of phase.lanes) {
      longest = Math.max(longest, lane);
      shortest = Math.min(shortest, lane);
    }
    if (order === group) {
      if (phase.laneWidth !== width)
        throw new RangeError(
          "one sequence group must keep a single lane width",
        );
      longest = Math.max(longest, shortest + duration);
    }
    wall += longest;
  }
  return phases.has(group) ? wall : wall + duration;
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
      const wall = projectedWall(candidate.phases, group, width, duration);
      if (
        wall < chosenWall ||
        (wall === chosenWall && candidate.items.length < chosen.items.length)
      ) {
        chosen = candidate;
        chosenWall = wall;
      }
    }
    chosen.phases = place(chosen.phases, entry, duration);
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

export class CiTestSequencer extends BaseSequencer {
  override async shard(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const historyDirectory = process.env.REA_CI_TEST_HISTORY_DIRECTORY;
    const shard = this.ctx.config.shard;
    if (!historyDirectory || !shard) return super.shard(files);
    const root = this.ctx.config.root;
    const durations = await readTestHistory(historyDirectory, root);
    if (!durations) return super.shard(files);

    const weighted = files.map((item) => {
      const path = testPath(root, item.moduleId);
      const projectWorkers = item.project.config.maxWorkers;
      const laneWidth =
        typeof projectWorkers === "number" &&
        Number.isInteger(projectWorkers) &&
        projectWorkers >= 1
          ? projectWorkers
          : 1;
      return {
        item,
        key: path + "\0" + item.project.name + "\0" + item.pool,
        duration: durations.get(path),
        laneWidth,
        groupOrder: item.project.config.sequence.groupOrder,
      };
    });
    const shards = allocateByDuration(weighted, shard.count);
    return shards ? shards[shard.index - 1]! : super.shard(files);
  }
}
