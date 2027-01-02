import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";

import { fc, it } from "@fast-check/vitest";
import { describe, expect, vi } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { createVitest } from "vitest/node";
import { z } from "zod";
import {
  CI_TEST_SELECTION_TEST,
  SELECTION_TEST_FIXTURES,
} from "../../../scripts/ci/scopes.mjs";
import { planTestShardInputs } from "../../../scripts/ci/plan-test-shards.mjs";
import { projectForTest } from "../../../scripts/lib/test-projects.mjs";
import {
  commitWorkflowInputs,
  workflowGit,
} from "../../support/workflowGit.js";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

import {
  allocateByDuration,
  CiTestSequencer,
  parseTestDurations,
  readTestDurations,
  readTestHistory,
  scheduleWall,
  WindowsCuratedSequencer,
} from "../../ciTestSequencer.js";

it("starts isolated Windows projects earlier without crossing sequence groups", async () => {
  const root = await createTestTempDirectory("rea-ci-windows-order-");
  await writeFile(join(root, "sample.test.ts"), "");
  const vitest = closedAfterTest(
    await createVitest({
      root,
      config: false,
      watch: false,
      projects: [
        { test: { name: "process-boundary", sequence: { groupOrder: 1 } } },
        { test: { name: "cli-boundary", isolate: false } },
        { test: { name: "process-global" } },
        { test: { name: "boundary" } },
      ],
    }),
  );
  const files = await vitest.globTestSpecifications();
  const ordered = await new WindowsCuratedSequencer(vitest).sort(files);
  expect(ordered.map((file) => file.project.name)).toEqual([
    "boundary",
    "process-global",
    "cli-boundary",
    "process-boundary",
  ]);
});

it("keeps timed shard order when Vitest sorts with a separate sequencer", async ({
  onTestFinished,
}) => {
  const root = await createTestTempDirectory("rea-ci-timed-order-");
  const fast = "large.test.ts";
  const slow = "small.test.ts";
  const unknown = "new.test.ts";
  await writeFile(join(root, fast), " ".repeat(100));
  await writeFile(join(root, slow), " ");
  await writeFile(join(root, unknown), "  ");
  const vitest = closedAfterTest(
    await createVitest({
      root,
      config: false,
      watch: false,
      shard: "1/1",
      projects: [
        {
          test: { name: "serial", maxWorkers: 1, sequence: { groupOrder: 1 } },
        },
        { test: { name: "beta", maxWorkers: 2 } },
        { test: { name: "alpha", maxWorkers: 2 } },
      ],
    }),
  );
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("REA_CI_TEST_HISTORY_DIRECTORY", root);
  const files = await vitest.globTestSpecifications();
  const sorter = new CiTestSequencer(vitest);
  const order = async () => {
    const shard = await new CiTestSequencer(vitest).shard(files);
    const ordered = await sorter.sort(shard);
    return ordered.map((file) => [file.project.name, basename(file.moduleId)]);
  };
  await writeFile(
    join(root, "test-results.json"),
    JSON.stringify({
      version: 1,
      success: true,
      files: [
        { name: fast, durationMs: 1 },
        { name: slow, durationMs: 100 },
      ],
    }),
  );
  expect(await order()).toEqual([
    ["alpha", unknown],
    ["alpha", slow],
    ["alpha", fast],
    ["beta", unknown],
    ["beta", slow],
    ["beta", fast],
    ["serial", fast],
    ["serial", unknown],
    ["serial", slow],
  ]);
  vi.stubEnv("REA_CI_TEST_HISTORY_DIRECTORY", undefined);
  expect(await order()).toEqual([
    ["alpha", fast],
    ["alpha", unknown],
    ["alpha", slow],
    ["beta", fast],
    ["beta", unknown],
    ["beta", slow],
    ["serial", fast],
    ["serial", unknown],
    ["serial", slow],
  ]);
});

async function timedCheckout(
  tier: "fast" | "full",
  names: string[],
  inputs: string[] = [],
) {
  const projects = new Set(names.map(projectForTest));
  const root = await createTestTempDirectory("rea-planned-shard-");
  await commitWorkflowInputs(
    root,
    Object.fromEntries([...names, ...inputs].map((path) => [path, ""])),
  );
  const vitest = closedAfterTest(
    await createVitest({
      root,
      config: false,
      watch: false,
      projects: Array.from(projects, ({ name, include, exclude = [] }) => ({
        test: {
          name,
          include: [...include],
          exclude: [...exclude],
          maxWorkers: 1,
        },
      })),
      sequence: { sequencer: CiTestSequencer },
      shard: tier === "fast" ? "1/9" : "1/12",
    }),
  );
  vi.stubEnv("REA_CI_TEST_HISTORY_DIRECTORY", root);
  await expect(planTestShardInputs(vitest, tier)).resolves.toBeUndefined();
  await writeFile(
    join(root, "test-results.json"),
    JSON.stringify({
      version: 1,
      success: true,
      files: names.map((name) => ({ name, durationMs: 1 })),
    }),
  );
  const historyOutput = join(root, "staged");
  await mkdir(join(root, "previous-2"));
  await writeFile(
    join(root, "previous-2", "test-results.json"),
    JSON.stringify({
      version: 1,
      success: true,
      files: [{ name: names[0], durationMs: 7 }],
    }),
  );
  const encoded = await planTestShardInputs(vitest, tier, historyOutput);
  const weights = await readTestHistory(historyOutput, root);
  expect(weights).toEqual(await readTestHistory(root, root));
  expect(weights?.get(names[0]!)).toBe(4);
  vi.stubEnv("REA_CI_TEST_HISTORY_DIRECTORY", historyOutput);
  const plan = z
    .record(z.string(), z.object({ files: z.string(), inputs: z.string() }))
    .parse(JSON.parse(encoded ?? "null"));
  const shards = Object.values(plan);
  expect(shards.flatMap(({ files }) => files.split("\n")).toSorted()).toEqual(
    names.toSorted(),
  );
  return { root, vitest, plan, shards };
}

it("includes nested test inputs only on the coverage shard that reads them", async ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const fixtures = Object.values(SELECTION_TEST_FIXTURES);
  const release = "tests/conformance/releaseConfiguration.test.ts";
  const plugin = "tests/conformance/cursorPlugin.test.ts";
  const readmes = "tests/conformance/readmeConsistency.test.ts";
  const catalog = "tests/boundary/filesystem/productCatalog.test.ts";
  const variants = "tests/conformance/architectureVariantDocs.test.ts";
  const comparison = "tests/conformance/artifactComparisonDocs.test.ts";
  const parity = "tests/boundary/cli/cliParityGoldens.test.ts";
  const efficiency = [
    "tests/boundary/browser/electronActiveHook.test.ts",
    "tests/boundary/cli/nativeEfficiencyComparison.test.ts",
    "tests/evaluation/analysisEfficiencyComparison.test.ts",
  ];
  const { plan, shards } = await timedCheckout("full", [
    release,
    plugin,
    readmes,
    catalog,
    variants,
    comparison,
    parity,
    ...efficiency,
    CI_TEST_SELECTION_TEST,
    ...fixtures,
    ...Array.from({ length: 164 }, (_, i) => `tests/evaluation/${i}.test.ts`),
  ]);
  expect(Object.keys(plan)).toEqual(
    Array.from({ length: 12 }, (_, i) => `${i + 1}/12`),
  );
  expect(shards.some(({ inputs }) => inputs.includes(".test.ts"))).toBe(true);
  for (const { files, inputs } of shards) {
    const assigned = files.split("\n");
    const expected = assigned.includes(CI_TEST_SELECTION_TEST)
      ? fixtures.filter((path) => !assigned.includes(path))
      : [];
    if (!assigned.includes(release)) expected.push("!/CHANGELOG.md");
    if (!assigned.includes(plugin)) expected.push("!/assets/rea-plugin.png");
    if (!assigned.includes(release) && !assigned.includes(plugin))
      expected.push("!/.cursor-plugin/");
    if (!assigned.includes(readmes))
      expected.push("!/docs/verification/analysis-efficiency/");
    if (!assigned.includes(readmes) && !assigned.includes(catalog))
      expected.push("!/docs/readme/");
    if (!assigned.includes(catalog)) {
      expected.push("!/docs/development/");
      if (!assigned.includes(variants)) expected.push("!/docs/providers/");
      if (!assigned.includes(comparison)) expected.push("!/docs/reference/");
      if (![release, plugin, readmes].some((test) => assigned.includes(test)))
        expected.push("!/docs/getting-started/");
    }
    expected.push("!/licenses/");
    if (!assigned.includes(parity))
      expected.push("!/tests/fixtures/cli-parity/");
    if (![readmes, ...efficiency].some((test) => assigned.includes(test)))
      expected.push("!/tests/support/analysis-efficiency/");
    expect(inputs.split("\n").filter(Boolean).toSorted()).toEqual(
      expected.toSorted(),
    );
  }
});

it("runs only assigned tests and preserves weights when Git requires a full checkout", async ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const scope = "tests/boundary/filesystem/ciChangeScope.test.ts";
  const input = "src/process/ExecFileOutput.test.ts";
  const { root, vitest, plan, shards } = await timedCheckout(
    "fast",
    [
      scope,
      ...Array.from({ length: 107 }, (_, i) => `tests/boundary/${i}.test.ts`),
    ],
    [input],
  );
  expect(Object.keys(plan)).toEqual(
    Array.from({ length: 9 }, (_, i) => `${i + 1}/10`),
  );
  for (const { files, inputs } of shards) {
    const readsScope = files.split("\n").includes(scope);
    const expected = [
      ...(readsScope ? [input] : []),
      "!/licenses/",
      ...(readsScope ? [] : ["!/docs/readme/"]),
      "!/docs/development/",
      "!/docs/getting-started/",
      "!/docs/providers/",
      "!/docs/reference/",
      "!/tests/fixtures/cli-parity/",
      "!/tests/support/analysis-efficiency/",
    ];
    expect(inputs.split("\n")).toEqual(expected);
  }
  const specs = await vitest.globTestSpecifications();
  const sequencer = new CiTestSequencer(vitest);
  const paths = (files: typeof specs) =>
    files.map((spec) => relative(root, spec.moduleId).replaceAll("\\", "/"));
  expect(paths(await sequencer.shard(specs))).toEqual(
    plan["1/10"]!.files.split("\n"),
  );
  const assigned = plan["2/10"]!.files;
  vi.stubEnv("REA_CI_SHARD_TESTS", assigned);
  expect(paths(await sequencer.shard(specs))).toEqual(assigned.split("\n"));
  expect(process.env.REA_CI_SHARD_TESTS).toBeUndefined();
  for (const invalid of ["absent.test.ts", scope + "\n" + scope]) {
    vi.stubEnv("REA_CI_SHARD_TESTS", invalid);
    await expect(sequencer.shard(specs)).rejects.toThrow(
      "Missing assigned test",
    );
  }
  await workflowGit(root, ["rm", "--cached", scope]);
  await workflowGit(root, ["commit", "-qm", "leave an untracked test"]);
  const fallback = join(root, "fallback");
  await expect(
    planTestShardInputs(vitest, "fast", fallback),
  ).resolves.toBeUndefined();
  expect(await readTestHistory(fallback, root)).toEqual(
    await readTestHistory(root, root),
  );
});

it("checks the original path and mode of every test before narrowing fast shards", async ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const { root, vitest, plan } = await timedCheckout(
    "fast",
    Array.from({ length: 108 }, (_, i) => `tests/boundary/${i}.test.ts`),
  );
  const head = await workflowGit(root, ["rev-parse", "HEAD"]);
  const addGitlink = async (path: string) => {
    await workflowGit(root, [
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${head},${path}`,
    ]);
    await workflowGit(root, ["commit", "-qm", "add gitlink"]);
  };
  await workflowGit(root, [
    "update-index",
    "--chmod=+x",
    "tests/boundary/0.test.ts",
  ]);
  await addGitlink("tests/fixture");
  await expect(planTestShardInputs(vitest, "fast")).resolves.toBe(
    JSON.stringify(plan),
  );
  await workflowGit(root, ["config", "core.quotePath", "true"]);
  for (const path of ["src/linked.test.ts", "src/café.test.ts"]) {
    await addGitlink(path);
    await expect(planTestShardInputs(vitest, "fast")).resolves.toBeUndefined();
    await workflowGit(root, ["update-index", "--force-remove", path]);
  }
});

it("requires a successful v1 timing report and finite durations", () => {
  const root = resolve("/workspace/rea");
  const files = [{ name: "tests/valid.test.ts", durationMs: 10 }];
  for (const report of [
    { version: 2, success: true, files },
    { version: "1", success: true, files },
    { version: 1, success: false, files },
    { version: 1, success: "true", files },
    { version: 1, success: true, files: {} },
  ]) {
    expect(parseTestDurations(JSON.stringify(report), root)).toBeUndefined();
  }
  expect(
    parseTestDurations(
      '{"version":1,"success":true,"files":[{"name":"a","durationMs":1e400}]}',
      root,
    ),
  ).toBeUndefined();
});

it.each([
  "tests/sub/../slow.test.ts",
  "./tests/slow.test.ts",
  "tests/slow.test.ts",
  "tests//slow.test.ts",
  "tests/./slow.test.ts",
  "tests/slow.test.ts/",
])("keeps relative and absolute timings for %s", (path) => {
  const root = resolve("/workspace/rea");
  for (const name of [path, `${root}/${path}`]) {
    const durations = parseTestDurations(
      JSON.stringify({
        version: 1,
        success: true,
        files: [{ name, durationMs: 70 }],
      }),
      root,
    );
    expect(durations, name).toEqual(new Map([["tests/slow.test.ts", 70]]));
  }
});

it("uses the middle of three large timings without overflowing", () => {
  const large = Number.MAX_VALUE;
  const items = [
    { item: "slow", key: "slow", duration: large },
    { item: "mid", key: "mid", duration: large * 0.75 },
    { item: "fast", key: "fast", duration: 1 },
    { item: "new", key: "new", duration: undefined },
  ];
  expect(allocateByDuration(items, 1)).toEqual([
    ["slow", "mid", "new", "fast"],
  ]);
});

describe("CI test history", () => {
  it("uses median file costs across trusted reports with partial samples", async () => {
    const root = await createTestTempDirectory("rea-ci-sequencer-");
    expect(await readTestHistory(root, root)).toBeUndefined();
    const sample = (name: string, durationMs: number) => ({ name, durationMs });
    const writeReport = async (
      slot: string,
      files: ReturnType<typeof sample>[],
      success = true,
    ) => {
      const directory = join(root, slot);
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "test-results.json"),
        JSON.stringify({ version: 1, success, files }),
      );
    };
    const unstable = "tests/unstable.test.ts";
    const older = "tests/older.test.ts";
    const newest = "tests/new.test.ts";
    await writeReport("previous-3", [sample(unstable, 20), sample(older, 40)]);
    expect(await readTestHistory(root, root)).toEqual(
      new Map([
        [unstable, 20],
        [older, 40],
      ]),
    );
    await writeReport("", [sample(unstable, 900), sample(newest, 24)]);
    await writeReport("previous-2", [
      sample(join(root, unstable), 30),
      sample(unstable, 25),
      sample(older, 60),
    ]);
    expect(await readTestHistory(root, root)).toEqual(
      new Map([
        [unstable, 30],
        [newest, 24],
        [older, 50],
      ]),
    );

    await writeReport("previous-2", [sample(unstable, 50)], false);
    expect(await readTestHistory(root, root)).toEqual(
      new Map([
        [unstable, 460],
        [newest, 24],
        [older, 40],
      ]),
    );
  });

  it("resolves absolute file names against an implicit working directory", () => {
    const name = "tests/example.test.ts";
    expect(
      parseTestDurations(
        JSON.stringify({
          version: 1,
          success: true,
          files: [
            { name: resolve(name), durationMs: 42 },
            { name: resolve("../outside.test.ts"), durationMs: 100 },
          ],
        }),
        "",
      ),
    ).toEqual(new Map([[name, 42]]));
  });

  it("uses only successful in-root file durations", () => {
    const root = resolve("/workspace/rea");
    const durations = parseTestDurations(
      JSON.stringify({
        version: 1,
        success: true,
        files: [
          { name: "tests/slow.test.ts", durationMs: 75 },
          {
            name: join(root, "tests/slow.test.ts"),
            durationMs: 100,
          },
          {
            name: join(root, "tests/slow.test.ts"),
            durationMs: 60,
          },
          {
            name: resolve(root, "../outside.test.ts"),
            durationMs: 990,
          },
          { name: `${root}/tests/../../outside.test.ts`, durationMs: 990 },
          { name: "tests/..", durationMs: 990 },
          { name: "../outside.test.ts", durationMs: 990 },
          { name: root, durationMs: 990 },
          { name: root + "-sibling/tests/slow.test.ts", durationMs: 990 },
          { name: "tests/../../outside.test.ts", durationMs: 990 },
          { name: "tests/negative.test.ts", durationMs: -1 },
          { name: "tests/zero.test.ts", durationMs: 0 },
          { name: "tests/invalid.test.ts", durationMs: "100" },
          { name: 42, durationMs: 100 },
          { name: "tests/missing-duration.test.ts" },
          [],
          null,
        ],
      }),
      root,
    );

    expect(durations).toEqual(new Map([["tests/slow.test.ts", 100]]));
    expect(
      parseTestDurations(
        JSON.stringify({
          success: true,
          numFailedTests: 0,
          testResults: [
            { name: "tests/legacy.test.ts", startTime: 0, endTime: 100 },
          ],
        }),
        root,
      ),
    ).toBeUndefined();
    expect(parseTestDurations("not json", root)).toBeUndefined();
    expect(parseTestDurations("null", root)).toBeUndefined();
  });

  it("falls back for missing history while preserving real filesystem errors", async () => {
    const temporaryRoot = await createTestTempDirectory("rea-ci-sequencer-");
    const missing = await readTestDurations(
      join(temporaryRoot, "missing.json"),
      temporaryRoot,
    );
    expect(missing).toBeUndefined();

    const directory = join(temporaryRoot, "directory");
    await mkdir(directory);
    const reportPath = join(temporaryRoot, "report.json");
    await writeFile(reportPath, "{");
    expect(await readTestDurations(reportPath, temporaryRoot)).toBeUndefined();

    await expect(
      readTestDurations(directory, temporaryRoot),
    ).rejects.toMatchObject({
      code: "EISDIR",
    });
  });
});

describe("duration shard allocation", () => {
  it.prop([
    fc.uniqueArray(fc.integer({ min: 0, max: 10_000 }), {
      minLength: 1,
      maxLength: 80,
    }),
    fc.integer({ min: 3, max: 8 }),
  ])(
    "is complete, disjoint, reference-preserving, and input-order independent",
    (ids, shardCount) => {
      const items = ids.map((id, index) => ({
        id,
        path: `tests/${id}.test.ts`,
        project: `project-${id % 3}`,
        pool: id % 2 === 0 ? "forks" : "threads",
        duration: index > 0 && id % 5 === 0 ? undefined : (id % 17) + 1,
      }));
      const specifications = items.map((item) => ({
        item,
        key: `${item.path}\0${item.project}\0${item.pool}`,
        duration: item.duration,
      }));
      const shards = allocateByDuration(specifications, shardCount);
      const reversedShards = allocateByDuration(
        [...specifications].reverse(),
        shardCount,
      );

      expect(shards).toBeDefined();
      expect(reversedShards).toEqual(shards);
      const assigned = shards!.flat();
      expect(assigned).toHaveLength(items.length);
      expect(new Set(assigned).size).toBe(items.length);
      expect(assigned.every((item) => items.includes(item))).toBe(true);
    },
  );

  it("keeps tied path, project, pool, and new-file entries deterministic", () => {
    const timedSharedFile = (id: string, project: string, pool: string) => ({
      id,
      path: "tests/shared.test.ts",
      project,
      pool,
      duration: 10,
    });
    const items = [
      timedSharedFile("a", "alpha", "forks"),
      timedSharedFile("b", "beta", "forks"),
      timedSharedFile("c", "beta", "threads"),
      {
        id: "new",
        path: "tests/new.test.ts",
        project: "alpha",
        pool: "forks",
        duration: undefined,
      },
    ];
    const specifications = items.map((item) => ({
      item,
      key: `${item.path}\0${item.project}\0${item.pool}`,
      duration: item.duration,
    }));
    const shards = allocateByDuration(specifications, 3);
    const reversedShards = allocateByDuration([...specifications].reverse(), 3);

    expect(shards).toBeDefined();
    expect(reversedShards).toEqual(shards);
    expect(shards!.flat()).toHaveLength(items.length);
    expect(new Set(shards!.flat()).size).toBe(items.length);
  });

  it("keeps each file whole and runs the serial group after the parallel group", () => {
    const parallel = (id: string, duration: number) => ({
      item: id,
      key: id,
      duration,
      laneWidth: 2,
      groupOrder: 0,
    });
    const serial = (id: string, duration: number) => ({
      item: id,
      key: id,
      duration,
      laneWidth: 1,
      groupOrder: 1,
    });
    const paired = [
      parallel("wide", 300),
      parallel("peer", 300),
      parallel("third", 300),
    ];
    expect(scheduleWall(paired.slice(0, 1), 1)).toBe(300);
    expect(scheduleWall(paired.slice(0, 2), 1)).toBe(300);
    expect(scheduleWall(paired, 1)).toBe(600);
    const uneven = [10, 4, 3, 2].map((cost) => parallel(String(cost), cost));
    expect(scheduleWall(uneven, 1)).toBe(10);
    expect(
      scheduleWall([parallel("ordinary", 100), serial("tail", 60)], 1),
    ).toBe(160);
    expect(() =>
      scheduleWall(
        [parallel("wide", 10), { ...parallel("wide", 10), laneWidth: 1 }],
        1,
      ),
    ).toThrow(RangeError);

    const packed = [
      parallel("ordinary", 100),
      serial("tail-a", 60),
      serial("tail-b", 60),
    ];
    expect(allocateByDuration(packed, 2)).toEqual([
      ["ordinary"],
      ["tail-a", "tail-b"],
    ]);
    const spread = [
      parallel("wide", 300),
      serial("tail-a", 100),
      serial("tail-b", 100),
      parallel("small", 40),
    ];
    const shards = allocateByDuration(spread, 2);
    expect(shards).toEqual([["wide"], ["tail-a", "tail-b", "small"]]);
    expect(
      scheduleWall(
        spread.filter((entry) => entry.item === "wide"),
        1,
      ),
    ).toBe(300);
    expect(
      Math.max(
        ...shards!.map((ids) =>
          scheduleWall(
            spread.filter((entry) => ids.includes(entry.item)),
            1,
          ),
        ),
      ),
    ).toBe(300);
  });
});

it("uses both shards when equal files fit into spare workers in one shard", () => {
  const items = ["a", "b"].map((key) => ({
    item: key,
    key,
    duration: 20,
    laneWidth: 2,
  }));
  expect(allocateByDuration(items, 2)).toEqual([["a"], ["b"]]);
});

it("keeps a worker pair available when a serial test would extend the slowest shard", () => {
  const items = [
    { item: "a", key: "a", duration: 100, groupOrder: 0, laneWidth: 2 },
    { item: "b", key: "b", duration: 100, groupOrder: 0, laneWidth: 2 },
    { item: "c", key: "c", duration: 99, groupOrder: 1, laneWidth: 1 },
  ];
  const shards = allocateByDuration(items, 2)!;
  expect(allocateByDuration(items.toReversed(), 2)).toEqual(shards);
  expect(shards.flat().sort()).toEqual(["a", "b", "c"]);
  const walls = shards.map((ids) =>
    scheduleWall(
      items.filter(({ item }) => ids.includes(item)),
      1,
    ),
  );
  expect(walls.sort((a, b) => a - b)).toEqual([99, 100]);
});

it("retains duration order when packing serial tests first only ties", () => {
  const items = [
    { item: "parallel", key: "parallel", duration: 100, laneWidth: 2 },
    { item: "serial", key: "serial", duration: 99, groupOrder: 1 },
  ];
  expect(allocateByDuration(items, 2)).toEqual([["parallel"], ["serial"]]);
});

it("keeps fractional phase costs in order when projected shard times tie", () => {
  const items = [
    { item: "a", key: "a", duration: 0.9, laneWidth: 4 },
    { item: "b", key: "b", duration: 0.6, laneWidth: 4 },
    { item: "c", key: "c", duration: 0.3, groupOrder: 1 },
    { item: "d", key: "d", duration: 0.2, groupOrder: 1 },
  ];
  expect(allocateByDuration(items, 2)).toEqual([
    ["a", "d"],
    ["b", "c"],
  ]);
});

it("preserves shard choices across mixed groups with partially occupied lanes", () => {
  const entries = Array.from({ length: 12 }, (_, i) => ({
    item: i,
    key: String(i),
    duration: 12 - i,
    groupOrder: i % 3,
    laneWidth: 1 + (i % 3),
  }));
  const expected = [
    [0, 4, 7],
    [3, 1, 10],
    [6, 9, 2, 5, 8, 11],
  ];
  expect(allocateByDuration(entries, 3)).toEqual(expected);
  expect(allocateByDuration(entries.toReversed(), 3)).toEqual(expected);
});
