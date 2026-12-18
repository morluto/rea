import { execFile } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  isGhRateLimitError,
  parseGitHubTimestamp,
  validateRepository,
} from "./github-api.mjs";
import { collectJobTimings } from "./job-timings.mjs";

const execFileAsync = promisify(execFile);
const OUTPUT_DIRECTORY = join(".cache", "ci-job-timings");
const MAX_BUFFER = 16 * 1024 * 1024;
const API_TIMEOUT_MS = 30_000;
const WORKFLOWS = [
  { id: "ci.yml", name: "CI" },
  { id: "release.yml", name: "Release" },
];
const LOOKBACK_MS = 24 * 60 * 60 * 1_000;
const MAX_RUNS_PER_WORKFLOW = 100;
const TIME_BUDGET_MS = 240_000;
const MAX_CONCURRENT_RUNS = 4;

export async function collectJobTimingsBatch({
  repository,
  outputDirectory = OUTPUT_DIRECTORY,
  observedAt = new Date().toISOString(),
  env = process.env,
  now = Date.now,
  collect = collectJobTimings,
} = {}) {
  const identity = validateRepository(repository);
  const started = now();
  const cutoffMs = started - LOOKBACK_MS;
  const cutoff = new Date(cutoffMs).toISOString();
  const manifest = {
    schemaVersion: 1,
    observedAt,
    repository: identity,
    selection: {
      workflows: WORKFLOWS,
      status: "completed",
      createdAfter: cutoff,
      lookbackHours: 24,
      overlap: "Each scheduled run re-reads the preceding 24 hours.",
      pagination:
        "Run listings use the first 100; jobs are paginated within the remaining time and 16 MiB response limits.",
      maxRunsPerWorkflow: MAX_RUNS_PER_WORKFLOW,
      timeBudgetMs: TIME_BUDGET_MS,
      exhaustive: false,
    },
    coverage: {
      workflowsQueried: [],
      runsListed: 0,
      selectedRuns: 0,
      collectedRuns: 0,
    },
    truncation: [],
    errors: [],
    runs: [],
    elapsedMs: 0,
  };
  const budgetExpired = () => now() - started >= TIME_BUDGET_MS;

  let rateLimited = false;
  const selected = [];
  const attempts = new Set();
  for (const workflow of WORKFLOWS) {
    if (budgetExpired()) {
      manifest.truncation.push("Time budget reached while listing workflows.");
      break;
    }
    try {
      const latest = new Map();
      const response = await apiJson(
        `repos/${identity}/actions/workflows/${workflow.id}/runs?status=completed&exclude_pull_requests=true&created=%3E%3D${encodeURIComponent(cutoff)}&per_page=${String(MAX_RUNS_PER_WORKFLOW)}&page=1`,
        env,
        started,
        now,
      );
      const { workflow_runs: runs, total_count: total } = response;
      if (!Array.isArray(runs))
        throw new Error("run listing must contain a workflow_runs array");
      const listed = runs.length;
      const reachedPageLimit =
        listed > MAX_RUNS_PER_WORKFLOW ||
        (listed === MAX_RUNS_PER_WORKFLOW && total !== listed);
      manifest.coverage.workflowsQueried.push(workflow.name);
      manifest.coverage.runsListed += listed;
      if (reachedPageLimit)
        manifest.truncation.push(
          `${workflow.name} run listing reached the 100-run first-page limit.`,
        );
      if (total !== undefined) {
        if (!Number.isSafeInteger(total) || total < listed)
          manifest.errors.push({
            scope: `workflow:${workflow.name}`,
            message: "Inconsistent workflow run total_count.",
          });
        else if (!reachedPageLimit && total > listed)
          manifest.truncation.push(
            `${workflow.name} run listing returned ${listed} of ${total} reported runs.`,
          );
      }
      for (const run of runs.slice(0, MAX_RUNS_PER_WORKFLOW)) {
        if (
          run?.status !== "completed" ||
          !Number.isSafeInteger(run.id) ||
          run.id <= 0 ||
          !Number.isSafeInteger(run.run_attempt) ||
          run.run_attempt <= 0
        ) {
          manifest.errors.push({
            scope: `workflow:${workflow.name}`,
            runId: run?.id ?? null,
            message:
              "Run record missing completed status, numeric id, or numeric latest attempt.",
          });
          continue;
        }
        const createdAtMs = parseGitHubTimestamp(run.created_at);
        if (!Number.isFinite(createdAtMs)) {
          manifest.errors.push({
            scope: `workflow:${workflow.name}`,
            runId: run.id,
            message: "Run record has an invalid creation timestamp.",
          });
          continue;
        }
        if (createdAtMs < cutoffMs) continue;
        const key = `${run.id}-${run.run_attempt}`;
        if (attempts.has(key)) {
          manifest.errors.push({
            scope: `workflow:${workflow.name}`,
            runId: run.id,
            runAttempt: run.run_attempt,
            message: "Duplicate workflow attempt in run inventory.",
          });
          continue;
        }
        attempts.add(key);
        const previous = latest.get(run.id);
        if (previous !== undefined) {
          manifest.errors.push({
            scope: `workflow:${workflow.name}`,
            runId: run.id,
            message: "Multiple attempts for one run in the workflow listing.",
          });
          if (previous.run.runAttempt > run.run_attempt) continue;
        }
        latest.set(run.id, {
          createdAtMs,
          run: {
            id: run.id,
            runAttempt: run.run_attempt,
            workflow: workflow.name,
            event: typeof run.event === "string" ? run.event : null,
            headBranch:
              typeof run.head_branch === "string" ? run.head_branch : null,
            conclusion: run.conclusion ?? null,
            createdAt: run.created_at,
          },
        });
      }
      for (const entry of latest.values()) selected.push(entry);
    } catch (cause) {
      manifest.errors.push({
        scope: `workflow:${workflow.name}`,
        message: errorMessage(cause),
      });
      if (isGhRateLimitError(cause)) {
        rateLimited = true;
        break;
      }
    }
  }

  selected.sort((left, right) => right.createdAtMs - left.createdAtMs);
  manifest.coverage.selectedRuns = selected.length;
  const collectRun = async (run) => {
    const runRecord = {
      ...run,
      status: "pending",
      rawPath: null,
      reportPath: null,
      error: null,
    };
    manifest.runs.push(runRecord);
    const runDirectory = join(
      outputDirectory,
      "runs",
      `${String(run.id)}-${String(run.runAttempt)}`,
    );
    try {
      const result = await collect({
        repository: identity,
        runId: String(run.id),
        runAttempt: String(run.runAttempt),
        outputDirectory: runDirectory,
        env,
        timeoutMs: Math.max(
          1,
          Math.min(API_TIMEOUT_MS, TIME_BUDGET_MS - (now() - started)),
        ),
      });
      runRecord.status = "collected";
      runRecord.rawPath = result.rawPath;
      runRecord.reportPath = result.reportPath;
      if (run.workflow === "CI" && run.event === "pull_request")
        runRecord.selectionShadow = selectionShadowCost(result.report.jobs);
      manifest.coverage.collectedRuns += 1;
    } catch (cause) {
      runRecord.status = "error";
      runRecord.error = errorMessage(cause);
      if (isGhRateLimitError(cause)) rateLimited = true;
    }
  };
  let nextRun = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(MAX_CONCURRENT_RUNS, selected.length) },
      async () => {
        while (!rateLimited && nextRun < selected.length && !budgetExpired())
          await collectRun(selected[nextRun++].run);
      },
    ),
  );
  for (const run of manifest.runs) {
    if (run.status === "error")
      manifest.errors.push({
        scope: "run",
        runId: run.id,
        runAttempt: run.runAttempt,
        message: run.error,
      });
  }
  if (rateLimited)
    manifest.truncation.push(
      "GitHub API rate limit reached while collecting timings.",
    );
  else if (nextRun < selected.length)
    manifest.truncation.push(
      "Time budget reached; selected runs remain unattempted.",
    );
  return await writeManifest(outputDirectory, manifest, started, now, env);
}

function selectionShadowCost(jobs) {
  const classifier = jobs.find((job) => job.name === "Classify changes");
  if (
    !classifier?.steps.some(
      (step) =>
        step.name === "Record affected-test prediction before the full suite" &&
        step.conclusion === "success",
    )
  )
    return null;
  let measuredSeconds = 0;
  let unknownJobs = 0;
  for (const job of jobs) {
    if (
      job.name !== "Source tests" &&
      !/^Test shard \(\d+\/\d+\)$/u.test(job.name)
    )
      continue;
    if (
      job.conclusion === "skipped" ||
      job.runnerId === 0 ||
      job.runnerStartUnobserved
    )
      continue;
    if (job.runnerId === null || job.execution.seconds === null) unknownJobs++;
    else measuredSeconds += job.execution.seconds;
  }
  return { measuredSeconds, unknownJobs };
}

async function apiJson(endpoint, env, started, now) {
  const timeout = Math.max(
    1,
    Math.min(API_TIMEOUT_MS, TIME_BUDGET_MS - (now() - started)),
  );
  const { stdout } = await execFileAsync("gh", ["api", endpoint], {
    env,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    timeout,
  });
  try {
    return JSON.parse(stdout);
  } catch (cause) {
    throw new Error("GitHub Actions API returned malformed JSON", { cause });
  }
}

async function writeManifest(outputDirectory, manifest, started, now, env) {
  manifest.elapsedMs = Math.max(0, now() - started);
  if (
    manifest.elapsedMs >= TIME_BUDGET_MS &&
    !manifest.truncation.some((item) => item.includes("Time budget"))
  )
    manifest.truncation.push("Time budget reached.");
  await mkdir(outputDirectory, { recursive: true });
  const manifestPath = join(outputDirectory, "batch-manifest.json");
  await writeFile(
    manifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  if (env.GITHUB_STEP_SUMMARY)
    await appendBatchSummary(env.GITHUB_STEP_SUMMARY, manifest, manifestPath);
  return { manifestPath, manifest };
}

async function appendBatchSummary(summaryPath, manifest, manifestPath) {
  const { collectedRuns: collected } = manifest.coverage;
  const failed = manifest.runs.length - collected;
  const shadows = manifest.runs.flatMap((run) =>
    run.selectionShadow ? [run.selectionShadow] : [],
  );
  const minutes =
    shadows.reduce((sum, shadow) => sum + shadow.measuredSeconds, 0) / 60;
  const unknown = shadows.reduce((sum, shadow) => sum + shadow.unknownJobs, 0);
  const lines = [
    "### Batched CI timing snapshot",
    "",
    `Observed ${manifest.observedAt}; collected ${String(collected)} of ${String(manifest.coverage.selectedRuns)} selected recent completed runs (${String(failed)} run errors).`,
    `Coverage uses the first ${String(MAX_RUNS_PER_WORKFLOW)} runs per workflow created in the preceding 24 hours and a ${String(TIME_BUDGET_MS / 1_000)} second total budget. This sample is bounded and is not exhaustive.`,
    `Recorded affected-test predictions: ${shadows.length} PR attempts, ${minutes.toFixed(1)} observed source and shard runner-minutes, ${unknown} jobs with unknown cost. These minutes measure the broad suites that actually ran.`,
    `Manifest: \`${manifestPath}\`.`,
    ...manifest.truncation.map((message) => `- Truncated: ${message}`),
    ...manifest.errors.map(
      ({ scope, message }) => `- Error (${scope}): ${message}`,
    ),
    "",
  ];
  await appendFile(summaryPath, lines.join("\n"), "utf8");
}

function errorMessage(cause) {
  return cause instanceof Error ? cause.message : String(cause);
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const result = await collectJobTimingsBatch({
      repository: process.env.CI_REPOSITORY,
      outputDirectory: process.env.CI_JOB_TIMINGS_DIRECTORY ?? OUTPUT_DIRECTORY,
    });
    process.stdout.write(
      `Wrote batch manifest for ${String(result.manifest.coverage.collectedRuns)} collected runs to ${result.manifestPath}\n`,
    );
  } catch (cause) {
    process.stderr.write(`CI timing batch failed: ${errorMessage(cause)}\n`);
    process.exitCode = 1;
  }
}
