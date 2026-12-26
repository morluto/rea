import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { executeWorkflowFixture } from "../../support/workflowGit.js";

const batchScript = fileURLToPath(
  new URL("../../../scripts/ci/job-timings-batch.mjs", import.meta.url),
);

const readBatchManifest = async (outputDirectory: string) =>
  JSON.parse(
    await readFile(join(outputDirectory, "batch-manifest.json"), "utf8"),
  );

it("collects the latest attempt for recent completed CI and Release runs into a bounded manifest", async () => {
  const recent = new Date().toISOString();
  const fixture = await createFixture([
    {
      workflow_runs: [
        {
          id: 42,
          event: "push",
          head_branch: "main",
          run_attempt: 3,
          status: "completed",
          conclusion: "failure",
          created_at: new Date(Date.parse(recent) + 1_000).toISOString(),
        },
        {
          id: 41,
          run_attempt: 1,
          status: "completed",
          conclusion: "cancelled",
          created_at: recent,
        },
      ],
    },
    {
      workflow_runs: [
        {
          id: 43,
          run_attempt: 2,
          status: "completed",
          conclusion: "success",
          created_at: new Date(Date.parse(recent) + 2_000).toISOString(),
        },
      ],
    },
    ["43-2", completedJobs(43, 2, "Release lane", "success", recent, 50)],
    ["42-3", completedJobs(42, 3, "Failed lane", "failure", recent, 55)],
    ["41-1", completedJobs(41, 1, "Cancelled lane", "cancelled", recent, 30)],
  ]);
  const result = await runBatch(fixture);
  const manifest = await readBatchManifest(fixture.outputDirectory);
  const calls = (await readFile(fixture.calls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

  for (const workflow of ["ci.yml", "release.yml"])
    expect(calls).toContainEqual([
      "api",
      expect.stringContaining(
        `/workflows/${workflow}/runs?status=completed&exclude_pull_requests=true`,
      ),
    ]);
  expect(result.stdout).toContain("3 collected runs");
  expect(
    await readFile(join(fixture.directory, "summary.md"), "utf8"),
  ).toContain("collected 3 of 3");
  expect(manifest.selection).toMatchObject({
    lookbackHours: 24,
    maxRunsPerWorkflow: 100,
    exhaustive: false,
  });
  expect(manifest.coverage).toMatchObject({
    workflowsQueried: ["CI", "Release"],
    selectedRuns: 3,
    collectedRuns: 3,
  });
  expect(manifest.truncation).toEqual([]);
  expect(manifest.errors).toEqual([]);
  expect(manifest.runs).toMatchObject([
    { id: 43, runAttempt: 2, conclusion: "success" },
    {
      id: 42,
      runAttempt: 3,
      conclusion: "failure",
      event: "push",
      headBranch: "main",
    },
    {
      id: 41,
      runAttempt: 1,
      conclusion: "cancelled",
      event: null,
      headBranch: null,
    },
  ]);
  for (const { id, runAttempt, status, rawPath, reportPath } of manifest.runs) {
    const directory = join(
      fixture.outputDirectory,
      "runs",
      `${id}-${runAttempt}`,
    );
    expect({ status, rawPath, reportPath }).toEqual({
      status: "collected",
      rawPath: join(directory, "jobs.json"),
      reportPath: join(directory, "report.json"),
    });
    await expect(readFile(rawPath, "utf8")).resolves.toBeTruthy();
    await expect(readFile(reportPath, "utf8")).resolves.toBeTruthy();
  }
  expect(calls).toContainEqual([
    "api",
    "--paginate",
    "--slurp",
    "repos/example/rea/actions/runs/42/attempts/3/jobs?per_page=100",
  ]);
  expect(calls).toContainEqual([
    "api",
    "--paginate",
    "--slurp",
    "repos/example/rea/actions/runs/41/attempts/1/jobs?per_page=100",
  ]);
  const failedReport = JSON.parse(
    await readFile(
      join(fixture.outputDirectory, "runs/42-3/report.json"),
      "utf8",
    ),
  );
  expect(failedReport.jobs[0].conclusion).toBe("failure");
  expect(failedReport.jobs[0].execution.seconds).toBe(55);
});

it("supplements a saturated CI list with scheduled runs and keeps one latest attempt", async () => {
  const at = new Date();
  const recent = at.toISOString();
  const schedule = {
    id: 41,
    event: "schedule",
    head_branch: "main",
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    created_at: new Date(at.getTime() - 4 * 60 * 60 * 1_000).toISOString(),
  };
  const overlap = { ...schedule, id: 42, created_at: recent };
  const mixed = [
    overlap,
    ...Array.from({ length: 99 }, (_, index) => ({
      ...overlap,
      id: 100 + index,
      event: "pull_request",
    })),
  ];
  const fixture = await createFixture([
    { total_count: 250, workflow_runs: mixed },
    { total_count: 0, workflow_runs: [] },
    [
      "schedule",
      {
        total_count: 3,
        workflow_runs: [
          { ...overlap, run_attempt: 2 },
          schedule,
          { ...overlap, id: 999, event: "push" },
        ],
      },
    ],
  ]);
  const { collectJobTimingsBatch } = await import(
    pathToFileURL(batchScript).href
  );
  const collected: string[] = [];
  const { manifest } = await collectJobTimingsBatch({
    repository: "example/rea",
    outputDirectory: fixture.outputDirectory,
    env: fixtureEnvironment(fixture),
    collect: async ({
      runId,
      runAttempt,
    }: {
      runId: string;
      runAttempt: string;
    }) => {
      collected.push(`${runId}-${runAttempt}`);
      return { report: { jobs: [] }, rawPath: "raw", reportPath: "report" };
    },
  });
  expect(manifest.coverage).toMatchObject({
    scheduledCiQueried: true,
    runsListed: 103,
    selectedRuns: 101,
    collectedRuns: 101,
  });
  expect(
    manifest.runs.filter(
      ({ event }: { event: string }) => event === "schedule",
    ),
  ).toMatchObject([
    { id: 42, runAttempt: 2 },
    { id: 41, runAttempt: 1 },
  ]);
  expect(collected).not.toContain("42-1");
  expect(collected).not.toContain("999-1");
  expect(manifest.errors).toMatchObject([
    { scope: "workflow:CI:schedule", runId: 999 },
  ]);
  const calls = await readFile(fixture.calls, "utf8");
  expect(calls).toContain("per_page=24&page=1&event=schedule");
});

it("counts only confirmed prediction attempts and assigned portable runner time", async () => {
  const at = new Date().toISOString();
  const run = {
    id: 72,
    run_attempt: 1,
    event: "pull_request",
    status: "completed",
    conclusion: "failure",
    created_at: at,
  };
  const job = (name: string, seconds: number) =>
    completedJobs(72, 1, name, "success", at, seconds)[0]!.jobs[0]!;
  const classifier = job("Classify changes", 8);
  const jobs = [
    {
      ...classifier,
      steps: [
        {
          name: "Record affected-test prediction before the full suite",
          conclusion: "success",
        },
      ],
    },
    { ...job("Test shard (1/12)", 50), runner_id: 1 },
    { ...job("Source tests", 40), runner_id: 2 },
    { ...job("Test shard (2/12)", 10), runner_id: 0, conclusion: "cancelled" },
    {
      ...job("Test shard (4/12)", 10),
      runner_id: null,
      conclusion: "cancelled",
    },
    { ...job("Test shard (3/12)", 10), runner_id: 3, completed_at: null },
    { ...job("Static checks", 100), runner_id: 4 },
  ];
  const fixture = await createFixture([
    { workflow_runs: [run] },
    { workflow_runs: [] },
    [
      "72-1",
      [
        {
          total_count: jobs.length,
          jobs: jobs.map((job, index) => ({ ...job, id: index + 1 })),
        },
      ],
    ],
  ]);
  await runBatch(fixture);
  const manifest = await readBatchManifest(fixture.outputDirectory);
  expect(manifest.runs[0].selectionShadow).toEqual({
    measuredSeconds: 90,
    unknownJobs: 1,
  });
  expect(
    await readFile(join(fixture.directory, "summary.md"), "utf8"),
  ).toContain("1.5 observed source and shard runner-minutes");
});

it("records listing and per-run errors without claiming complete coverage", async () => {
  const recent = new Date().toISOString();
  const fixture = await createFixture([
    {
      workflow_runs: [
        {
          id: 7,
          run_attempt: 2,
          status: "completed",
          conclusion: "success",
          created_at: recent,
        },
      ],
    },
    { error: true },
    ["7-2", { jobs: "malformed" }],
  ]);
  await runBatch(fixture);
  const manifest = await readBatchManifest(fixture.outputDirectory);
  expect(manifest.selection.exhaustive).toBe(false);
  expect(manifest.errors).toMatchObject([
    { scope: "workflow:Release" },
    { scope: "run" },
  ]);
  expect(manifest.runs[0]).toMatchObject({
    id: 7,
    runAttempt: 2,
    status: "error",
  });
});

it("retains valid recent runs after malformed records in the same listing", async () => {
  const recent = new Date().toISOString();
  const run = (id: number, created_at: unknown = recent) => ({
    id,
    run_attempt: 1,
    status: "completed",
    created_at,
  });
  const fixture = await createFixture([
    {
      workflow_runs: [
        run(81),
        null,
        run(82, { toString: null, valueOf: null }),
        run(83, "2025-02-30T00:00:00Z"),
        run(84, new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()),
        run(0),
        run(85),
      ],
    },
    { workflow_runs: [] },
    ["81-1", completedJobs(81, 1, "First", "success", recent, 10)],
    ["85-1", completedJobs(85, 1, "Later", "success", recent, 20)],
  ]);
  await runBatch(fixture);
  const manifest = await readBatchManifest(fixture.outputDirectory);
  expect(manifest.coverage).toMatchObject({
    runsListed: 7,
    selectedRuns: 2,
    collectedRuns: 2,
  });
  expect(manifest.runs.map((record: { id: number }) => record.id)).toEqual([
    81, 85,
  ]);
  expect(manifest.errors).toMatchObject([
    { scope: "workflow:CI", runId: null },
    { scope: "workflow:CI", runId: 82 },
    { scope: "workflow:CI", runId: 83 },
    { scope: "workflow:CI", runId: 0 },
  ]);
});

it("settles admitted attempts in manifest order after the shared deadline", async () => {
  const startedAt = Date.now();
  const fixture = await createFixture([
    {
      workflow_runs: [8, 9, 10, 11, 12, 13].map((id) => ({
        id,
        run_attempt: 1,
        status: "completed",
        created_at: new Date(startedAt - id * 1000).toISOString(),
      })),
    },
    { workflow_runs: [] },
  ]);
  const result = await executeWorkflowFixture(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    const { collectJobTimingsBatch } = await import(${JSON.stringify(pathToFileURL(batchScript).href)});
    let clock = Date.now();
    const started = [];
    const completed = [];
    await collectJobTimingsBatch({
      repository: "example/rea",
      outputDirectory: process.env.CI_JOB_TIMINGS_DIRECTORY,
      now: () => clock,
      collect: async ({ runId, timeoutMs }) => {
        started.push([runId, timeoutMs]);
        if (runId === "8") {
          clock += 225000;
          // Finish the first attempt after its siblings.
          await new Promise(setImmediate);
        } else {
          await Promise.resolve();
          if (runId === "9") clock += 15001;
        }
        completed.push(runId);
        if (runId === "8" || runId === "10")
          throw new Error("fixture request error");
        return { rawPath: "jobs.json", reportPath: "report.json", report: { jobs: [] } };
      },
    });
    process.stdout.write(JSON.stringify({ started, completed }));
  `,
    ],
    { cwd: fixture.directory, env: fixtureEnvironment(fixture) },
  );
  const manifest = await readBatchManifest(fixture.outputDirectory);
  expect(JSON.parse(result.stdout)).toEqual({
    started: [
      ["8", 30_000],
      ["9", 15_000],
      ["10", 15_000],
      ["11", 15_000],
    ],
    completed: ["9", "10", "11", "8"],
  });
  expect(manifest.coverage).toMatchObject({
    selectedRuns: 6,
    collectedRuns: 2,
  });
  expect(manifest.runs).toMatchObject([
    { id: 8, status: "error" },
    { id: 9, status: "collected" },
    { id: 10, status: "error" },
    { id: 11, status: "collected" },
  ]);
  expect(manifest.errors).toMatchObject([
    { scope: "run", runId: 8 },
    { scope: "run", runId: 10 },
  ]);
  expect(manifest.truncation.join(" ")).toContain("Time budget");
});

it.each([
  {
    diagnostic: "gh: API rate limit exceeded for fixture (HTTP 403)",
    rateLimited: true,
  },
  {
    diagnostic: "gh: Too Many Requests (HTTP 429)",
    rateLimited: true,
  },
  {
    diagnostic: "gh: Resource not accessible by integration (HTTP 403)",
    rateLimited: false,
  },
])(
  "settles admitted timing attempts after $diagnostic",
  async ({ diagnostic, rateLimited }) => {
    const startedAt = Date.now();
    const ids = [8, 9, 10, 11, 12, 13];
    const fixture = await createFixture([
      {
        workflow_runs: ids.map((id) => ({
          id,
          run_attempt: 1,
          status: "completed",
          created_at: new Date(startedAt - id * 1_000).toISOString(),
        })),
      },
      { workflow_runs: [] },
    ]);
    const result = await executeWorkflowFixture(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    const { collectJobTimingsBatch } = await import(${JSON.stringify(pathToFileURL(batchScript).href)});
    const started = [];
    await collectJobTimingsBatch({
      repository: "example/rea",
      outputDirectory: process.env.CI_JOB_TIMINGS_DIRECTORY,
      collect: async ({ runId }) => {
        started.push(Number(runId));
        if (runId === "8") {
          throw Object.assign(new Error("fixture gh error"), {
            stderr: ${JSON.stringify(diagnostic + "\n")},
          });
        }
        await new Promise(setImmediate);
        return { rawPath: "jobs.json", reportPath: "report.json", report: { jobs: [] } };
      },
    });
    process.stdout.write(JSON.stringify(started));
  `,
      ],
      { cwd: fixture.directory, env: fixtureEnvironment(fixture) },
    );
    const expected = rateLimited ? ids.slice(0, 4) : ids;
    expect(JSON.parse(result.stdout)).toEqual(expected);
    const manifest = await readBatchManifest(fixture.outputDirectory);
    expect(manifest.coverage).toMatchObject({
      selectedRuns: ids.length,
      collectedRuns: expected.length - 1,
    });
    expect(manifest.runs).toMatchObject(
      expected.map((id) => ({ id, status: id === 8 ? "error" : "collected" })),
    );
    expect(manifest.errors).toMatchObject([{ scope: "run", runId: 8 }]);
    expect(manifest.truncation).toEqual(
      rateLimited
        ? ["GitHub API rate limit reached while collecting timings."]
        : [],
    );
  },
);

it("keeps oversized collection errors inside the failure report input budget", async () => {
  const fixture = await createFixture([
    {
      workflow_runs: [
        {
          id: 42,
          run_attempt: 1,
          status: "completed",
          created_at: new Date().toISOString(),
        },
      ],
    },
    { workflow_runs: [] },
  ]);
  const { collectJobTimingsBatch } = await import(
    pathToFileURL(batchScript).href
  );
  const { manifestPath } = await collectJobTimingsBatch({
    repository: "example/rea",
    outputDirectory: fixture.outputDirectory,
    env: fixtureEnvironment(fixture),
    collect: async () => {
      throw new Error(
        "command failed " + "x".repeat(5 * 1024 * 1024) + " HTTP 503",
      );
    },
  });
  const data = await readFile(manifestPath);
  expect(data.byteLength).toBeLessThan(8 * 1024 * 1024);
  const manifest = JSON.parse(data.toString("utf8"));
  expect(manifest.runs[0].error).toMatch(
    /^command failed .*\[truncated\].*HTTP 503$/u,
  );
  expect(manifest.errors[0].message).toBe(manifest.runs[0].error);
  expect(
    (await readFile(join(fixture.directory, "summary.md"))).byteLength,
  ).toBeLessThan(1024 * 1024);
});

it("publishes a partial timing manifest when run inventory is throttled", async () => {
  const fixture = await createFixture([
    { error: "gh: You have exceeded a secondary rate limit. (HTTP 403)" },
    { workflow_runs: [] },
  ]);
  await runBatch(fixture);
  const manifest = await readBatchManifest(fixture.outputDirectory);
  expect(manifest.coverage.workflowsQueried).toEqual([]);
  expect(manifest.errors).toMatchObject([{ scope: "workflow:CI" }]);
  expect(manifest.truncation).toEqual([
    "GitHub API rate limit reached while collecting timings.",
  ]);
  const calls = (await readFile(fixture.calls, "utf8")).trim().split("\n");
  expect(calls).toHaveLength(1);
});

it("keeps multiline workflow errors in one summary item", async () => {
  const error = "first\r\nsecond\rthird\nlast";
  const fixture = await createFixture([{ error }, { workflow_runs: [] }]);
  await runBatch(fixture);
  const manifest = await readBatchManifest(fixture.outputDirectory);
  expect(manifest.errors).toMatchObject([
    { scope: "workflow:CI", message: expect.stringContaining(error) },
  ]);
  const summary = await readFile(join(fixture.directory, "summary.md"), "utf8");
  expect(
    summary
      .split("\n")
      .find((line) => line.startsWith("- Error (workflow:CI):")),
  ).toContain("first second third last");
});

function completedJobs(
  runId: number,
  attempt: number,
  name: string,
  conclusion: string,
  startedAt: string,
  seconds: number,
) {
  return [
    {
      total_count: 1,
      jobs: [
        {
          id: 1,
          run_id: runId,
          run_attempt: attempt,
          name,
          status: "completed",
          conclusion,
          created_at: startedAt,
          started_at: startedAt,
          completed_at: new Date(
            Date.parse(startedAt) + seconds * 1000,
          ).toISOString(),
          steps: [],
        },
      ],
    },
  ];
}

async function createFixture([ci, release, ...attempts]: readonly [
  unknown,
  unknown,
  ...(readonly [string, unknown])[],
]) {
  const directory = await createTestTempDirectory("rea-ci-job-timings-batch-");
  const fakeBin = join(directory, "bin");
  await mkdir(fakeBin);
  const responsePath = join(directory, "responses.json");
  const calls = join(directory, "calls.jsonl");
  await writeFile(
    responsePath,
    JSON.stringify({ ci, release, ...Object.fromEntries(attempts) }),
  );
  const fakeGh = join(fakeBin, "gh");
  await writeFile(
    fakeGh,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CI_GH_CALLS, JSON.stringify(args) + "\\n");
const [endpoint, query] = args.at(-1).split("?");
const workflow = /\\/workflows\\/(ci|release)\\.yml\\/runs$/u.exec(endpoint);
const attempt = /\\/runs\\/(\\d+)\\/attempts\\/(\\d+)\\/jobs$/u.exec(endpoint);
const scheduled = new URLSearchParams(query).get("event") === "schedule";
const key = scheduled ? "schedule" : workflow ? workflow[1] : attempt ? attempt[1] + "-" + attempt[2] : undefined;
const responses = JSON.parse(fs.readFileSync(process.env.CI_GH_RESPONSES, "utf8"));
const response = key === "schedule" ? responses.schedule ?? { total_count: 0, workflow_runs: [] } : responses[key];
if (response === undefined) throw new Error("Missing fixture response for " + endpoint);
if (response && response.error) { process.stderr.write(typeof response.error === "string" ? response.error : "fixture API error"); process.exitCode = 1; }
else process.stdout.write(JSON.stringify(response));
`,
  );
  await chmod(fakeGh, 0o755);
  return {
    directory,
    fakeBin,
    responses: responsePath,
    calls,
    outputDirectory: join(directory, ".cache", "ci-job-timings"),
  };
}

function runBatch(fixture: Awaited<ReturnType<typeof createFixture>>) {
  return executeWorkflowFixture(process.execPath, [batchScript], {
    cwd: fixture.directory,
    env: fixtureEnvironment(fixture),
  });
}

function fixtureEnvironment(
  fixture: Awaited<ReturnType<typeof createFixture>>,
) {
  return {
    ...process.env,
    PATH: `${fixture.fakeBin}${delimiter}${process.env.PATH ?? ""}`,
    CI_REPOSITORY: "example/rea",
    CI_JOB_TIMINGS_DIRECTORY: fixture.outputDirectory,
    CI_GH_CALLS: fixture.calls,
    CI_GH_RESPONSES: fixture.responses,
    GITHUB_STEP_SUMMARY: join(fixture.directory, "summary.md"),
  };
}

it.each([true, false])(
  "collects only the newest listed attempt per workflow run (latest first: %s)",
  async (latestFirst) => {
    const at = new Date().toISOString();
    const first = {
      id: 52,
      run_attempt: 1,
      status: "completed",
      created_at: at,
      conclusion: "failure",
    };
    const latest = { ...first, run_attempt: 2, conclusion: "success" };
    const fixture = await createFixture([
      { workflow_runs: latestFirst ? [latest, first] : [first, latest] },
      { workflow_runs: [] },
      ["52-1", completedJobs(52, 1, "Build", "failure", at, 10)],
      ["52-2", completedJobs(52, 2, "Build", "success", at, 10)],
    ]);
    await runBatch(fixture);
    const manifest = await readBatchManifest(fixture.outputDirectory);
    expect(manifest.runs).toMatchObject([
      { id: 52, runAttempt: 2, status: "collected", conclusion: "success" },
    ]);
    expect(manifest.coverage.selectedRuns).toBe(1);
    expect(manifest.errors).toMatchObject([
      { scope: "workflow:CI", runId: 52 },
    ]);
  },
);

it.each(["CI", "Release"] as const)(
  "preserves the first observation when %s repeats an attempt",
  async (repeatsIn) => {
    const recent = new Date().toISOString();
    const run = {
      id: 42,
      run_attempt: 2,
      status: "completed",
      created_at: recent,
      conclusion: "failure",
    };
    const duplicate = { ...run, conclusion: "success" };
    const anotherAttempt = { ...run, run_attempt: 1, conclusion: "cancelled" };
    const fixture = await createFixture([
      { workflow_runs: repeatsIn === "CI" ? [run, duplicate] : [run] },
      {
        workflow_runs:
          repeatsIn === "Release"
            ? [duplicate, anotherAttempt]
            : [anotherAttempt],
      },
      ["42-2", completedJobs(42, 2, "First observation", "failure", recent, 5)],
      ["42-1", completedJobs(42, 1, "Other attempt", "cancelled", recent, 3)],
    ]);
    await runBatch(fixture);
    const manifest = await readBatchManifest(fixture.outputDirectory);
    expect(manifest.coverage).toMatchObject({
      runsListed: 3,
      selectedRuns: 2,
      collectedRuns: 2,
    });
    expect(manifest.runs).toMatchObject([
      { id: 42, runAttempt: 2, workflow: "CI", conclusion: "failure" },
      { id: 42, runAttempt: 1, workflow: "Release", conclusion: "cancelled" },
    ]);
    expect(manifest.errors).toMatchObject([
      { scope: `workflow:${repeatsIn}`, runId: 42, runAttempt: 2 },
    ]);
    const first = JSON.parse(
      await readFile(
        join(fixture.outputDirectory, "runs/42-2/report.json"),
        "utf8",
      ),
    );
    expect(first.jobs).toMatchObject([{ name: "First observation" }]);
  },
);

it("reports a short workflow inventory while still collecting valid observations", async () => {
  const recent = new Date().toISOString();
  const fixture = await createFixture([
    {
      total_count: 3,
      workflow_runs: [
        { id: 52, run_attempt: 1, status: "completed", created_at: recent },
      ],
    },
    { total_count: 0, workflow_runs: [] },
    ["52-1", completedJobs(52, 1, "Build", "success", recent, 10)],
  ]);
  await runBatch(fixture);
  const manifest = await readBatchManifest(fixture.outputDirectory);
  expect(manifest.coverage.collectedRuns).toBe(1);
  expect(manifest.truncation).toEqual([
    expect.stringContaining("CI run listing returned 1 of 3"),
  ]);
});

it("keeps a complete 100-run workflow inventory complete at the first-page limit", async () => {
  const recent = new Date().toISOString();
  const workflowRuns = Array.from({ length: 100 }, (_, index) => ({
    id: 52 + index,
    run_attempt: 1,
    status: "completed",
    created_at: index === 0 ? recent : "2000-01-01T00:00:00.000Z",
  }));
  const fixture = await createFixture([
    { total_count: 100, workflow_runs: workflowRuns },
    { total_count: 0, workflow_runs: [] },
    ["52-1", completedJobs(52, 1, "Build", "success", recent, 10)],
  ]);
  await runBatch(fixture);
  const manifest = await readBatchManifest(fixture.outputDirectory);
  expect(manifest.coverage.runsListed).toBe(100);
  expect(manifest.truncation).toEqual([]);
});

it.each([
  ["1", 1],
  [0, 1],
  ["100", 100],
  [99, 100],
] as const)(
  "records inconsistent total %j with %i listed runs",
  async (total, listed) => {
    const recent = new Date().toISOString();
    const workflowRuns = Array.from({ length: listed }, (_, index) => ({
      id: 52 + index,
      run_attempt: 1,
      status: "completed",
      created_at: index === 0 ? recent : "2000-01-01T00:00:00.000Z",
    }));
    const fixture = await createFixture([
      { total_count: total, workflow_runs: workflowRuns },
      { total_count: 0, workflow_runs: [] },
      ["52-1", completedJobs(52, 1, "Build", "success", recent, 10)],
    ]);
    await runBatch(fixture);
    const manifest = await readBatchManifest(fixture.outputDirectory);
    expect(manifest.coverage.runsListed).toBe(listed);
    expect(manifest.truncation).toEqual(
      listed === 100
        ? [expect.stringContaining("100-run first-page limit")]
        : [],
    );
    expect(manifest.coverage.collectedRuns).toBe(1);
    expect(manifest.errors).toMatchObject([
      {
        scope: "workflow:CI",
        message: "Inconsistent workflow run total_count.",
      },
    ]);
  },
);

it("admits scheduled CI evidence before newer PRs exhaust the deadline", async () => {
  const start = Date.now();
  const run = (id: number, event: string) => ({
    id,
    event,
    status: "completed",
    run_attempt: 1,
    created_at: new Date(start - id * 1000).toISOString(),
  });
  const fixture = await createFixture([
    {
      workflow_runs: [
        ...[1, 2, 3, 4, 5].map((id) => run(id, "pull_request")),
        {
          ...run(6, "schedule"),
          event: null,
          run_attempt: 2,
          head_branch: "main",
          conclusion: "success",
        },
      ],
    },
    { workflow_runs: [] },
    ["schedule", { workflow_runs: [run(7, "schedule"), run(6, "schedule")] }],
  ]);
  const { collectJobTimingsBatch } = await import(
    pathToFileURL(batchScript).href
  );
  let clock = start;
  const started: string[] = [];
  await collectJobTimingsBatch({
    repository: "example/rea",
    outputDirectory: fixture.outputDirectory,
    env: fixtureEnvironment(fixture),
    now: () => clock,
    collect: async ({
      runId,
      runAttempt,
    }: {
      runId: string;
      runAttempt: string;
    }) => {
      started.push(`${runId}-${runAttempt}`);
      await Promise.resolve();
      clock = start + 240001;
      return { report: { jobs: [] }, rawPath: "raw", reportPath: "report" };
    },
  });
  expect(started).toEqual(["1-1", "2-1", "3-1", "6-2"]);
  const manifest = await readBatchManifest(fixture.outputDirectory);
  expect(manifest.runs).toContainEqual(
    expect.objectContaining({
      id: 6,
      runAttempt: 2,
      event: "schedule",
      headBranch: "main",
      conclusion: "success",
      status: "collected",
    }),
  );
});
