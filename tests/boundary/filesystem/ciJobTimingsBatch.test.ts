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
    completedJobs(43, 2, "Release lane", "success", recent, 50),
    completedJobs(42, 3, "Failed lane", "failure", recent, 55),
    completedJobs(41, 1, "Cancelled lane", "cancelled", recent, 30),
  ]);
  const result = await runBatch(fixture);
  const manifest = await readBatchManifest(fixture.outputDirectory);
  const calls = JSON.parse(await readFile(fixture.calls, "utf8"));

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
    { ...job("Test shard (3/12)", 10), runner_id: 3, completed_at: null },
    { ...job("Static checks", 100), runner_id: 4 },
  ];
  const fixture = await createFixture([
    { workflow_runs: [run] },
    { workflow_runs: [] },
    [
      {
        total_count: jobs.length,
        jobs: jobs.map((job, index) => ({ ...job, id: index + 1 })),
      },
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
    { jobs: "malformed" },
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
    completedJobs(81, 1, "First", "success", recent, 10),
    completedJobs(85, 1, "Later", "success", recent, 20),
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

it("retains a partial manifest when its collection budget is exhausted", async () => {
  const fixture = await createFixture([
    {
      workflow_runs: [8, 9].map((id) => ({
        id,
        run_attempt: 1,
        status: "completed",
        created_at: new Date().toISOString(),
      })),
    },
    { workflow_runs: [] },
  ]);
  await executeWorkflowFixture(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    const { collectJobTimingsBatch } = await import(${JSON.stringify(pathToFileURL(batchScript).href)});
    let clock = Date.now();
    await collectJobTimingsBatch({
      repository: "example/rea",
      outputDirectory: process.env.CI_JOB_TIMINGS_DIRECTORY,
      now: () => clock,
      collect: async () => {
        clock += 240001;
        throw new Error("fixture request exhausted the remaining budget");
      },
    });
  `,
    ],
    { cwd: fixture.directory, env: fixtureEnvironment(fixture) },
  );
  const manifest = await readBatchManifest(fixture.outputDirectory);
  expect(manifest.coverage).toMatchObject({
    selectedRuns: 2,
    collectedRuns: 0,
  });
  expect(manifest.runs).toHaveLength(1);
  expect(manifest.runs[0]).toMatchObject({ status: "error" });
  expect(manifest.truncation.join(" ")).toContain("Time budget");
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

async function createFixture(responses: unknown[]) {
  const directory = await createTestTempDirectory("rea-ci-job-timings-batch-");
  const fakeBin = join(directory, "bin");
  await mkdir(fakeBin);
  const responsePath = join(directory, "responses.json");
  const calls = join(directory, "calls.json");
  await writeFile(responsePath, JSON.stringify(responses));
  await writeFile(calls, "[]");
  const fakeGh = join(fakeBin, "gh");
  await writeFile(
    fakeGh,
    `#!/usr/bin/env node
const fs = require("node:fs");
const calls = JSON.parse(fs.readFileSync(process.env.CI_GH_CALLS, "utf8"));
calls.push(process.argv.slice(2));
fs.writeFileSync(process.env.CI_GH_CALLS, JSON.stringify(calls));
const responses = JSON.parse(fs.readFileSync(process.env.CI_GH_RESPONSES, "utf8"));
const response = responses[calls.length - 1];
if (response && response.error) { process.stderr.write("fixture API error"); process.exitCode = 1; }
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
      completedJobs(42, 2, "First observation", "failure", recent, 5),
      completedJobs(42, 1, "Other attempt", "cancelled", recent, 3),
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
