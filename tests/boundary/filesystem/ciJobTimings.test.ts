import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  executeWorkflowFixture,
  workflowGit,
} from "../../support/workflowGit.js";

const reporter = fileURLToPath(
  new URL("../../../scripts/ci/job-timings.mjs", import.meta.url),
);

const attempt = { run_id: 42, run_attempt: 2 };

const completedJobFixture = (name: string, details: Record<string, unknown>) =>
  createFixture([
    {
      total_count: 1,
      jobs: [{ ...attempt, id: 1, name, status: "completed", ...details }],
    },
  ]);

it("merges paginated jobs, reports elapsed metrics, and preserves raw responses", async () => {
  const fixture = await createFixture([
    {
      total_count: 4,
      jobs: [
        {
          ...attempt,
          id: 1,
          name: "Build package",
          workflow_name: "CI",
          status: "completed",
          conclusion: "success",
          created_at: "2026-10-13T00:00:00Z",
          started_at: "2026-10-13T00:00:10Z",
          completed_at: "2026-10-13T00:01:10Z",
          steps: [
            {
              name: "Install dependencies (npm ci)",
              started_at: "2026-10-13T00:00:10Z",
              completed_at: "2026-10-13T00:00:40Z",
            },
            {
              name: "Upload artifact",
              started_at: "2026-10-13T00:00:40Z",
              completed_at: "2026-10-13T00:00:41Z",
            },
          ],
        },
      ],
    },
    {
      total_count: 4,
      jobs: [
        {
          ...attempt,
          id: 2,
          name: "Queued lane",
          status: "queued",
          created_at: "2026-10-13T00:00:00Z",
          started_at: "2026-10-13T00:00:00Z",
          completed_at: null,
          steps: [],
        },
        {
          ...attempt,
          name: "Running lane",
          id: 3,
          status: "in_progress",
          created_at: "2026-10-13T00:00:00Z",
          started_at: "2026-10-13T00:00:15Z",
          completed_at: null,
          steps: [
            {
              name: "Download artifacts",
              started_at: "2026-10-13T00:00:20Z",
              completed_at: "2026-10-13T00:00:22Z",
            },
          ],
        },
        {
          ...attempt,
          id: 4,
          name: "Skipped lane",
          status: "completed",
          conclusion: "skipped",
          created_at: "2026-10-13T00:00:00Z",
          started_at: "2026-10-13T00:00:00Z",
          completed_at: "2026-10-13T00:00:00Z",
          steps: [],
        },
      ],
    },
  ]);
  const result = await runReporter(fixture);
  const report = JSON.parse(
    await readFile(join(fixture.outputDirectory, "report.json"), "utf8"),
  );

  expect(report.run.snapshot).toContain("partial");
  expect(report.counts).toMatchObject({
    jobs: 4,
    completed: 2,
    skipped: 1,
    queueUnknown: 2,
    executionUnknown: 3,
    completedExecutionUnknown: 0,
  });
  expect(report.aggregates.queueSeconds).toMatchObject({
    count: 2,
    p50: 10,
    p95: 15,
  });
  expect(report.aggregates.completedExecutionSeconds).toMatchObject({
    count: 1,
    p50: 60,
    p95: 60,
  });
  expect(report.aggregates.summedCompletedJobElapsedSeconds).toMatchObject({
    value: 60,
    knownCount: 1,
    unknownCount: 0,
    label: expect.stringContaining("not CPU time"),
  });
  expect(report.jobs[1].queue).toEqual({
    seconds: null,
    reason: "job start is not established by its status",
  });
  expect(report.jobs[3].queue).toEqual({
    seconds: null,
    reason: "job was skipped",
  });
  expect(report.jobs[3].execution).toEqual({
    seconds: null,
    reason: "job was skipped",
  });
  expect(report.stepCosts.npmCi[0].duration.seconds).toBe(30);
  expect(report.stepCosts.artifactUpload[0].duration.seconds).toBe(1);
  expect(report.stepCosts.artifactDownload[0].duration.seconds).toBe(2);
  expect(report.stepCostInterpretation).toContain(
    "not total artifact transfer costs",
  );
  expect(report.cpuSeconds).toBeUndefined();
  expect(result.stdout).toContain("4 job timing records");
  expect(
    await readFile(join(fixture.outputDirectory, "jobs.json"), "utf8"),
  ).toBe(fixture.raw);
  const summary = await readFile(fixture.summary, "utf8");
  expect(summary).toContain("point-in-time snapshot");
  expect(summary).toContain("unknown");
  expect(summary).toContain("not CPU time");
  expect(summary).toContain("60 s");
  expect(summary).toContain("not total artifact transfer costs");
  const args = JSON.parse(await readFile(fixture.args, "utf8"));
  expect(args).toEqual([
    "api",
    "--paginate",
    "--slurp",
    "repos/example/rea/actions/runs/42/attempts/2/jobs?per_page=100",
  ]);
});

const workflowSteps = z.object({
  jobs: z.record(
    z.string(),
    z.object({
      steps: z
        .array(
          z.object({
            name: z.string().optional(),
            uses: z.string().optional(),
            run: z.string().optional(),
          }),
        )
        .optional(),
    }),
  ),
});

it.each(["ci.yml", "release.yml"])(
  "counts artifact actions from %s under their jobs API names",
  async (filename) => {
    const { jobs } = workflowSteps.parse(
      parse(
        await readFile(
          new URL(`../../../.github/workflows/${filename}`, import.meta.url),
          "utf8",
        ),
      ),
    );
    const steps = Object.values(jobs).flatMap(({ steps }) => steps ?? []);
    const namesFor = (action: string) =>
      steps
        .filter(({ uses }) => uses?.startsWith(`actions/${action}-artifact@`))
        .map(({ name, uses }) => name ?? `Run ${uses}`);
    const uploads = namesFor("upload");
    const downloads = namesFor("download");
    expect(uploads.length + downloads.length).toBeGreaterThan(0);
    const fixture = await completedJobFixture(filename, {
      steps: [...uploads, ...downloads, "Cache npm package downloads"].map(
        (name) => ({
          name,
          started_at: "2026-10-13T00:00:00Z",
          completed_at: "2026-10-13T00:00:01Z",
        }),
      ),
    });
    await runReporter(fixture);
    const report = JSON.parse(
      await readFile(join(fixture.outputDirectory, "report.json"), "utf8"),
    );
    expect(report.stepCosts).toMatchObject({
      artifactUpload: uploads.map((name) => ({
        name,
        duration: { seconds: 1 },
      })),
      artifactDownload: downloads.map((name) => ({
        name,
        duration: { seconds: 1 },
      })),
    });
  },
);

it("counts named npm ci steps from the repository workflows", async () => {
  const directory = new URL("../../../.github/workflows/", import.meta.url);
  const names = new Set<string>();
  for (const filename of await readdir(directory)) {
    if (!/\.ya?ml$/u.test(filename)) continue;
    const { jobs } = workflowSteps.parse(
      parse(await readFile(new URL(filename, directory), "utf8")),
    );
    for (const job of Object.values(jobs)) {
      for (const { name, run } of job.steps ?? []) {
        const first = run
          ?.split(/\r?\n/u)
          .map((line) => line.trim())
          .find((line) => line && !line.startsWith("#"));
        if (name && first && /^npm\s+ci(?:\s|$)/u.test(first)) names.add(name);
      }
    }
  }
  expect(names.size).toBeGreaterThan(0);
  const fixture = await completedJobFixture("Dependency installs", {
    steps: [
      ...Array.from(names, (name) => ({ name, conclusion: "success" })),
      { name: "Cache npm package downloads", conclusion: "success" },
      {
        name: "Install deps for another package manager",
        conclusion: "success",
      },
      { name: "Install dependencies", conclusion: "skipped" },
    ],
  });
  await runReporter(fixture);
  const report = JSON.parse(
    await readFile(join(fixture.outputDirectory, "report.json"), "utf8"),
  );
  expect(report.stepCosts.npmCi).toMatchObject(
    Array.from(names, (name) => ({ name })),
  );
});

it("keeps carriage returns in job names inside one summary row", async () => {
  const name = "Build\r# section\r\nTest\nA|B";
  const fixture = await completedJobFixture(name, { conclusion: "success" });
  await runReporter(fixture);
  expect(await readFile(fixture.summary, "utf8")).toContain(
    "| Build # section Test A\\|B | completed |",
  );
  const report = JSON.parse(
    await readFile(join(fixture.outputDirectory, "report.json"), "utf8"),
  );
  expect(report.jobs[0].name).toBe(name);
});

it("excludes skipped artifact steps even when GitHub supplies timestamps", async () => {
  const at = "2026-10-13T00:00:10Z";
  const fixture = await completedJobFixture("Portable tests", {
    conclusion: "failure",
    steps: [
      {
        name: "Publish successful timing history",
        conclusion: "skipped",
        started_at: at,
        completed_at: at,
      },
      {
        name: "Upload reports artifact",
        conclusion: "success",
        started_at: at,
        completed_at: "2026-10-13T00:00:11Z",
      },
    ],
  });
  await runReporter(fixture);
  const report = JSON.parse(
    await readFile(join(fixture.outputDirectory, "report.json"), "utf8"),
  );
  expect(report.jobs[0].steps[0]).toMatchObject({
    name: "Publish successful timing history",
    duration: { seconds: null, reason: "step was skipped" },
  });
  expect(report.stepCosts.artifactUpload).toEqual([
    expect.objectContaining({
      name: "Upload reports artifact",
      duration: { seconds: 1, reason: null },
    }),
  ]);
});

it("excludes unassigned cancellations from job elapsed metrics", async () => {
  const created = "2026-10-13T00:00:00Z";
  const finished = "2026-10-13T00:01:10Z";
  const fixture = await createFixture([
    {
      total_count: 3,
      jobs: [
        {
          ...attempt,
          id: 1,
          name: "Cancelled in the queue",
          status: "completed",
          conclusion: "cancelled",
          runner_id: 0,
          runner_name: "",
          created_at: created,
          started_at: created,
          completed_at: finished,
          steps: [],
        },
        {
          ...attempt,
          id: 3,
          name: "Cancelled without runner metadata",
          status: "completed",
          conclusion: "cancelled",
          runner_id: null,
          runner_name: null,
          created_at: created,
          started_at: created,
          completed_at: finished,
          steps: [],
        },
        {
          ...attempt,
          id: 2,
          name: "Cancelled on a runner",
          status: "completed",
          conclusion: "cancelled",
          runner_id: 123,
          runner_name: "Hosted runner",
          created_at: created,
          started_at: "2026-10-13T00:00:10Z",
          completed_at: finished,
          steps: [],
        },
      ],
    },
  ]);
  await runReporter(fixture);
  const report = JSON.parse(
    await readFile(join(fixture.outputDirectory, "report.json"), "utf8"),
  );
  const unmeasured = {
    seconds: null,
    reason: "job runner start was not observed",
  };
  expect(report.jobs[0]).toMatchObject({
    conclusion: "cancelled",
    createdAt: created,
    startedAt: created,
    completedAt: finished,
    runnerStartUnobserved: true,
    queue: unmeasured,
    execution: unmeasured,
  });
  expect(report.jobs[1]).toMatchObject({
    runnerStartUnobserved: true,
    queue: unmeasured,
    execution: unmeasured,
  });
  expect(report.jobs[2]).toMatchObject({ runnerStartUnobserved: false });
  expect(report.aggregates.queueSeconds).toMatchObject({ count: 1, p50: 10 });
  expect(report.aggregates.completedExecutionSeconds).toMatchObject({
    count: 1,
    p50: 60,
  });
  expect(report.aggregates.summedCompletedJobElapsedSeconds).toMatchObject({
    value: 60,
    knownCount: 1,
    unknownCount: 2,
  });
});

it("marks invalid and out-of-order timestamps unknown instead of emitting negative durations", async () => {
  const fixture = await completedJobFixture("Invalid dates", {
    created_at: "not-a-date",
    started_at: "2026-10-13T00:00:10Z",
    completed_at: "2026-10-13T00:00:05Z",
    steps: [],
  });
  await runReporter(fixture);
  const report = JSON.parse(
    await readFile(join(fixture.outputDirectory, "report.json"), "utf8"),
  );

  expect(report.jobs[0].queue).toEqual({
    seconds: null,
    reason: "invalid timestamp",
  });
  expect(report.jobs[0].execution).toEqual({
    seconds: null,
    reason: "timestamps out of order",
  });
  expect(report.counts.completedExecutionUnknown).toBe(1);
  expect(report.aggregates.summedCompletedJobElapsedSeconds).toMatchObject({
    value: null,
    unknownCount: 1,
  });
});

it("fails on malformed pages or a failed GitHub API request", async () => {
  const malformed = await createFixture([{ jobs: "not-an-array" }]);
  await expect(runReporter(malformed)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(
      "GitHub jobs API page must contain a jobs array",
    ),
  });
  await expect(
    readFile(join(malformed.outputDirectory, "jobs.json"), "utf8"),
  ).resolves.toBe(malformed.raw);

  const failedApi = await createFixture([], { exitCode: 1 });
  await mkdir(failedApi.outputDirectory, { recursive: true });
  const oldRaw = join(failedApi.outputDirectory, "jobs.json");
  await writeFile(oldRaw, '{"prior":true}');
  await expect(runReporter(failedApi)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(
      "CI timing telemetry failed: Command failed: gh api",
    ),
  });
  await expect(readFile(oldRaw, "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it.each([
  [
    "missing page totals",
    "total_count does not match",
    [{ jobs: [{ ...attempt, id: 1, name: "Build", status: "completed" }] }],
  ],
  [
    "jobs with no usable identity",
    "invalid job ID",
    [
      {
        total_count: 2,
        jobs: [
          { ...attempt, id: 1, name: "Build", status: "completed" },
          { ...attempt, id: null, name: "Build", status: "completed" },
        ],
      },
    ],
  ],
  [
    "jobs from a different run",
    "belongs to a different workflow run or attempt",
    [
      {
        jobs: [
          { run_id: 43, run_attempt: 2, name: "test", status: "completed" },
        ],
      },
    ],
  ],
  [
    "jobs from a different attempt",
    "belongs to a different workflow run or attempt",
    [
      {
        jobs: [
          { run_id: 42, run_attempt: 1, name: "test", status: "completed" },
        ],
      },
    ],
  ],
  [
    "incomplete jobs",
    "total_count does not match",
    [
      {
        total_count: 2,
        jobs: [{ ...attempt, id: 1, name: "test", status: "completed" }],
      },
    ],
  ],
  [
    "duplicate jobs",
    "duplicate job IDs",
    [
      {
        total_count: 2,
        jobs: [{ ...attempt, id: 1, name: "test", status: "completed" }],
      },
      {
        total_count: 2,
        jobs: [{ ...attempt, id: 1, name: "test", status: "completed" }],
      },
    ],
  ],
])("keeps raw timing evidence and refuses %s", async (_label, error, pages) => {
  const fixture = await createFixture(pages);
  await mkdir(fixture.outputDirectory, { recursive: true });
  const report = join(fixture.outputDirectory, "report.json");
  await writeFile(report, '{"prior":true}');
  await expect(runReporter(fixture)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(error),
  });
  await expect(readFile(report, "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(
    readFile(join(fixture.outputDirectory, "jobs.json"), "utf8"),
  ).resolves.toBe(fixture.raw);
});

async function createFixture(
  pages: unknown[],
  { exitCode = 0 }: { exitCode?: number } = {},
) {
  const directory = await createTestTempDirectory("rea-ci-job-timings-");
  await workflowGit(directory, ["init", "--initial-branch=main"]);
  const fakeBin = join(directory, "bin");
  await mkdir(fakeBin);
  const raw = JSON.stringify(pages);
  const rawPath = join(directory, "gh-response.json");
  const args = join(directory, "gh-args.json");
  await writeFile(rawPath, raw);
  const fakeGh = join(fakeBin, "gh");
  await writeFile(
    fakeGh,
    `#!/usr/bin/env node\nconst fs = require("node:fs");\nfs.writeFileSync(process.env.CI_GH_ARGS, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(fs.readFileSync(process.env.CI_GH_RESPONSE, "utf8"));\nprocess.exitCode = ${String(exitCode)};\n`,
  );
  await chmod(fakeGh, 0o755);
  const outputDirectory = join(directory, ".cache", "ci-job-timings");
  const summary = join(directory, "summary.md");
  await writeFile(summary, "");
  return {
    directory,
    fakeBin,
    raw,
    rawPath,
    args,
    outputDirectory,
    summary,
  };
}

function runReporter(fixture: Awaited<ReturnType<typeof createFixture>>) {
  return executeWorkflowFixture(process.execPath, [reporter], {
    cwd: fixture.directory,
    env: {
      ...process.env,
      PATH: `${fixture.fakeBin}${delimiter}${process.env.PATH ?? ""}`,
      CI_REPOSITORY: "example/rea",
      CI_JOB_TIMINGS_DIRECTORY: fixture.outputDirectory,
      CI_GH_ARGS: fixture.args,
      CI_GH_RESPONSE: fixture.rawPath,
      CI_TIMING_RUN_ID: "42",
      CI_TIMING_RUN_ATTEMPT: "2",
      GITHUB_STEP_SUMMARY: fixture.summary,
    },
  });
}

it("excludes rolled dates from queue and step metrics while retaining valid execution", async () => {
  const invalid = "2026-02-29T00:00:00Z";
  const start = "2026-03-01T00:00:10Z";
  const fixture = await completedJobFixture("calendar", {
    created_at: invalid,
    started_at: start,
    completed_at: "2026-03-01T00:00:21Z",
    steps: [
      {
        name: "Install dependencies (npm ci)",
        started_at: invalid,
        completed_at: start,
      },
      {
        name: "Install dependencies (npm ci)",
        started_at: start,
        completed_at: "2026-03-01T00:00:21Z",
      },
    ],
  });
  await runReporter(fixture);
  const report = JSON.parse(
    await readFile(join(fixture.outputDirectory, "report.json"), "utf8"),
  );
  expect(report.jobs[0]).toMatchObject({
    createdAt: invalid,
    queue: { seconds: null, reason: "invalid timestamp" },
    execution: { seconds: 11 },
  });
  expect(report.stepCosts.npmCi).toMatchObject([
    { duration: { seconds: null, reason: "invalid timestamp" } },
    { duration: { seconds: 11 } },
  ]);
  expect(await readFile(fixture.summary, "utf8")).toContain(
    "| npmCi | 2 | 11 | 1 |",
  );
  expect(report.aggregates.queueSeconds.count).toBe(0);
});

it.each([
  { status: "in_progress", seconds: 0, expected: null },
  { status: "completed", seconds: 4, expected: 4 },
  { status: undefined, seconds: 6, expected: 6 },
])(
  "measures install time from the step's own status ($status)",
  async ({ status, seconds, expected }) => {
    const fixture = await completedJobFixture("Build", {
      status: "in_progress",
      steps: [
        {
          name: "Install dependencies (npm ci)",
          status,
          started_at: "2026-10-13T00:00:10Z",
          completed_at: new Date(
            Date.parse("2026-10-13T00:00:10Z") + seconds * 1000,
          ).toISOString(),
        },
      ],
    });
    await runReporter(fixture);
    const report = JSON.parse(
      await readFile(join(fixture.outputDirectory, "report.json"), "utf8"),
    );
    expect(report.jobs[0].steps[0].duration.seconds).toBe(expected);
    expect(report.stepCosts.npmCi[0].duration.seconds).toBe(expected);
  },
);
