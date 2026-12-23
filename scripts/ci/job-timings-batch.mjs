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
import { summaryTextLine } from "./summary-text.mjs";

const execFileAsync = promisify(execFile);
const OUTPUT_DIRECTORY = join(".cache", "ci-job-timings");
const MAX_BUFFER = 16 * 1024 * 1024;
const API_TIMEOUT_MS = 30_000;
const CI = { id: "ci.yml", name: "CI" };
const RELEASE = { id: "release.yml", name: "Release" };
const WORKFLOWS = [CI, RELEASE];
const LOOKBACK_MS = 24 * 60 * 60 * 1_000;
const MAX_RUNS_PER_WORKFLOW = 100;
const MAX_SCHEDULED_CI_RUNS = 24;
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
        "Mixed-event listings use the first 100 per workflow. A separate scheduled CI listing supplements them. Job listings use the remaining time and 16 MiB response limits.",
      maxRunsPerWorkflow: MAX_RUNS_PER_WORKFLOW,
      maxScheduledCiRuns: MAX_SCHEDULED_CI_RUNS,
      timeBudgetMs: TIME_BUDGET_MS,
      exhaustive: false,
    },
    coverage: {
      workflowsQueried: [],
      scheduledCiQueried: false,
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
  const selectedByWorkflow = new Map();
  const attempts = new Set();
  for (const workflow of [CI, { ...CI, event: "schedule" }, RELEASE]) {
    if (budgetExpired()) {
      manifest.truncation.push("Time budget reached while listing workflows.");
      break;
    }
    const { event } = workflow;
    const scheduled = event === "schedule";
    const label = scheduled ? "CI scheduled" : workflow.name;
    const scope = scheduled
      ? "workflow:CI:schedule"
      : `workflow:${workflow.name}`;
    const limit = scheduled ? MAX_SCHEDULED_CI_RUNS : MAX_RUNS_PER_WORKFLOW;
    const listingAttempts = scheduled ? new Set() : attempts;
    try {
      const latest = new Map();
      const eventFilter = scheduled ? "&event=schedule" : "";
      const response = await apiJson(
        `repos/${identity}/actions/workflows/${workflow.id}/runs?status=completed&exclude_pull_requests=true&created=%3E%3D${encodeURIComponent(cutoff)}&per_page=${String(limit)}&page=1${eventFilter}`,
        env,
        started,
        now,
      );
      const { workflow_runs: runs, total_count: total } = response;
      if (!Array.isArray(runs))
        throw new Error("run listing must contain a workflow_runs array");
      const listed = runs.length;
      const reachedPageLimit =
        listed > limit || (listed === limit && total !== listed);
      if (scheduled) manifest.coverage.scheduledCiQueried = true;
      else manifest.coverage.workflowsQueried.push(workflow.name);
      manifest.coverage.runsListed += listed;
      if (reachedPageLimit)
        manifest.truncation.push(
          `${label} run listing reached the ${String(limit)}-run first-page limit.`,
        );
      if (total !== undefined) {
        if (!Number.isSafeInteger(total) || total < listed)
          manifest.errors.push({
            scope,
            message: "Inconsistent workflow run total_count.",
          });
        else if (!reachedPageLimit && total > listed)
          manifest.truncation.push(
            `${label} run listing returned ${listed} of ${total} reported runs.`,
          );
      }
      for (const run of runs.slice(0, limit)) {
        if (
          run?.status !== "completed" ||
          !Number.isSafeInteger(run.id) ||
          run.id <= 0 ||
          !Number.isSafeInteger(run.run_attempt) ||
          run.run_attempt <= 0
        ) {
          manifest.errors.push({
            scope,
            runId: run?.id ?? null,
            message:
              "Run record missing completed status, numeric id, or numeric latest attempt.",
          });
          continue;
        }
        if (scheduled && run.event !== event) {
          manifest.errors.push({
            scope,
            runId: run.id,
            message: "Run record does not match the requested event.",
          });
          continue;
        }
        const createdAtMs = parseGitHubTimestamp(run.created_at);
        if (!Number.isFinite(createdAtMs)) {
          manifest.errors.push({
            scope,
            runId: run.id,
            message: "Run record has an invalid creation timestamp.",
          });
          continue;
        }
        if (createdAtMs < cutoffMs) continue;
        const key = `${run.id}-${run.run_attempt}`;
        if (listingAttempts.has(key)) {
          manifest.errors.push({
            scope,
            runId: run.id,
            runAttempt: run.run_attempt,
            message: "Duplicate workflow attempt in run inventory.",
          });
          continue;
        }
        listingAttempts.add(key);
        const previous = latest.get(run.id);
        if (previous !== undefined) {
          manifest.errors.push({
            scope,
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
      if (!scheduled) {
        selectedByWorkflow.set(workflow.name, latest);
        continue;
      }
      const recent = selectedByWorkflow.get(CI.name) ?? new Map();
      for (const [id, entry] of latest) {
        const previous = recent.get(id);
        if (
          previous !== undefined &&
          previous.run.event !== null &&
          previous.run.event !== event
        ) {
          manifest.errors.push({
            scope,
            runId: id,
            message:
              "Scheduled run conflicts with the event in the mixed listing.",
          });
          continue;
        }
        if (
          previous === undefined ||
          previous.run.runAttempt < entry.run.runAttempt
        )
          recent.set(id, entry);
        else if (previous.run.event === null) previous.run.event = event;
        attempts.add(`${id}-${entry.run.runAttempt}`);
      }
      selectedByWorkflow.set(CI.name, recent);
    } catch (cause) {
      manifest.errors.push({
        scope,
        message: errorMessage(cause),
      });
      if (isGhRateLimitError(cause)) {
        rateLimited = true;
        break;
      }
    }
  }

  const selected = [...selectedByWorkflow.values()].flatMap((runs) => [
    ...runs.values(),
  ]);
  selected.sort((left, right) => right.createdAtMs - left.createdAtMs);
  const scheduledIndex = selected.findIndex(
    ({ run }) => run.workflow === CI.name && run.event === "schedule",
  );
  if (scheduledIndex >= MAX_CONCURRENT_RUNS) {
    const [scheduled] = selected.splice(scheduledIndex, 1);
    selected.splice(MAX_CONCURRENT_RUNS - 1, 0, scheduled);
  }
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
    `Coverage uses the first ${String(MAX_RUNS_PER_WORKFLOW)} mixed-event runs per workflow and up to ${String(MAX_SCHEDULED_CI_RUNS)} scheduled CI runs created in the preceding 24 hours. The ${String(TIME_BUDGET_MS / 1_000)} second total budget limits this sample.`,
    `Recorded affected-test predictions: ${shadows.length} PR attempts, ${minutes.toFixed(1)} observed source and shard runner-minutes, ${unknown} jobs with unknown cost. These minutes measure the broad suites that actually ran.`,
    `Manifest: \`${manifestPath}\`.`,
    ...manifest.truncation.map((message) => `- Truncated: ${message}`),
    ...manifest.errors.map(
      ({ scope, message }) => `- Error (${scope}): ${summaryTextLine(message)}`,
    ),
    "",
  ];
  await appendFile(summaryPath, lines.join("\n"), "utf8");
}

function errorMessage(cause) {
  const message = cause instanceof Error ? cause.message : String(cause);
  const half = 512;
  if (message.length <= 2 * half) return message;
  return `${message.slice(0, half)} [truncated] ${message.slice(-half)}`;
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
