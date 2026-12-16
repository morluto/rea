import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { validateRepository, parseGitHubTimestamp } from "./github-api.mjs";
import { isGitHubId } from "./workflow-run.mjs";

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 16 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const OUTPUT_DIRECTORY = join(".cache", "ci-job-timings");
// The jobs API returns display names, without the action reference. Tests
// check these exceptions against the CI and Release workflow definitions.
const STEP_COSTS = [
  { key: "npmCi", pattern: /\bnpm ci\b/iu },
  {
    key: "artifactUpload",
    pattern: /upload.*artifact/iu,
    names: new Set([
      "Upload complete static diagnostics",
      "Upload complete deep static diagnostics",
      "Retain available reverse tools diagnostics",
      "Record affected-test prediction before the full suite",
      "Publish successful timing history",
      "Retain the exact qualified release package",
    ]),
  },
  {
    key: "artifactDownload",
    pattern: /download.*artifact/iu,
    names: new Set([
      "Download the classifier's affected-test prediction",
      "Download previous timing report",
      "Download the original qualified package",
    ]),
  },
];

/** Fetch and summarize one workflow attempt without turning telemetry into a gate. */
export async function collectJobTimings({
  repository,
  runId,
  runAttempt,
  outputDirectory = OUTPUT_DIRECTORY,
  summaryPath,
  observedAt = new Date().toISOString(),
  env = process.env,
  timeoutMs = TIMEOUT_MS,
}) {
  const identity = validateIdentity({ repository, runId, runAttempt });
  const reportPath = join(outputDirectory, "report.json");
  const rawPath = join(outputDirectory, "jobs.json");
  await rm(reportPath, { force: true });
  await rm(rawPath, { force: true });
  const endpoint = `repos/${identity.repository}/actions/runs/${identity.runId}/attempts/${identity.runAttempt}/jobs?per_page=100`;
  const { stdout } = await execFileAsync(
    "gh",
    ["api", "--paginate", "--slurp", endpoint],
    { env, encoding: "utf8", maxBuffer: MAX_BUFFER, timeout: timeoutMs },
  );
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(rawPath, stdout, "utf8");
  const jobs = parseAttemptJobs(stdout, identity, {
    requireTotalCount: true,
    requireJobIds: true,
  });
  const report = normalizeReport({ identity, jobs, observedAt });

  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  if (summaryPath !== undefined)
    await appendSummary(summaryPath, report, rawPath, reportPath);
  return { rawPath, reportPath, report };
}

/** Decode and validate retained or CLI-fetched job pages. */
export function parseAttemptJobs(stdout, identity, options) {
  let pages;
  try {
    pages = JSON.parse(stdout);
  } catch (cause) {
    throw new Error("GitHub jobs API returned malformed JSON", { cause });
  }
  return validateAttemptJobPages(pages, identity, options);
}

/** Validate structured job pages before using them as attempt evidence. */
export function validateAttemptJobPages(
  pages,
  identity,
  { requireTotalCount = false, requireJobIds = false } = {},
) {
  if (!Array.isArray(pages) || pages.length === 0)
    throw new Error("GitHub jobs API slurp must contain a nonempty page array");
  for (const page of pages)
    if (
      typeof page !== "object" ||
      page === null ||
      Array.isArray(page) ||
      !Array.isArray(page.jobs)
    )
      throw new Error("GitHub jobs API page must contain a jobs array");
  const jobs = pages.flatMap(({ jobs: pageJobs }, index) =>
    validateJobs(pageJobs, index, identity),
  );
  if (
    pages.some(
      ({ total_count }) =>
        (requireTotalCount || total_count !== undefined) &&
        total_count !== jobs.length,
    )
  )
    throw new Error(
      "GitHub jobs API total_count does not match the collected jobs",
    );
  const ids = new Set();
  for (const { id } of jobs) {
    if (!Number.isSafeInteger(id) || id <= 0) {
      if (requireJobIds)
        throw new Error("GitHub jobs API returned an invalid job ID");
      continue;
    }
    if (ids.has(id))
      throw new Error("GitHub jobs API contains duplicate job IDs");
    ids.add(id);
  }
  return jobs;
}

function validateIdentity({ repository, runId, runAttempt }) {
  validateRepository(repository);
  return {
    repository,
    runId: parsePositiveInteger(runId, "CI_TIMING_RUN_ID"),
    runAttempt: parsePositiveInteger(runAttempt, "CI_TIMING_RUN_ATTEMPT"),
  };
}

function parsePositiveInteger(value, name) {
  if (typeof value === "string" && isGitHubId(value)) return Number(value);
  throw new Error(`${name} must be a positive safe integer`);
}

function validateJobs(jobs, pageIndex, { runId, runAttempt }) {
  return jobs.map((job, jobIndex) => {
    if (
      typeof job !== "object" ||
      job === null ||
      Array.isArray(job) ||
      typeof job.name !== "string" ||
      job.name.length === 0 ||
      typeof job.status !== "string"
    )
      throw new Error(
        `GitHub jobs API page ${String(pageIndex + 1)} job ${String(jobIndex + 1)} is malformed`,
      );
    if (job.run_id !== runId || job.run_attempt !== runAttempt)
      throw new Error(
        `GitHub jobs API page ${String(pageIndex + 1)} job ${String(jobIndex + 1)} belongs to a different workflow run or attempt`,
      );
    return job;
  });
}

function normalizeReport({ identity, jobs, observedAt }) {
  const normalizedJobs = jobs.map(normalizeJob);
  const queues = [];
  const completedExecutions = [];
  let completed = 0;
  let skipped = 0;
  let completedExecutionUnknown = 0;
  const costs = Object.fromEntries(STEP_COSTS.map(({ key }) => [key, []]));
  for (const job of normalizedJobs) {
    if (job.queue.seconds !== null) queues.push(job.queue.seconds);
    if (job.status === "completed") completed += 1;
    if (job.conclusion === "skipped") skipped += 1;
    else if (job.status === "completed") {
      if (job.execution.seconds === null) completedExecutionUnknown += 1;
      else completedExecutions.push(job.execution.seconds);
    }
    for (const step of job.steps)
      if (step.costKey !== null)
        costs[step.costKey].push({ job: job.name, ...step });
  }
  const completedDurationSumSeconds = completedExecutions.reduce(
    (sum, seconds) => sum + seconds,
    0,
  );

  return {
    schemaVersion: 1,
    run: {
      ...identity,
      observedAt,
      snapshot:
        normalizedJobs.length > 0 && completed === normalizedJobs.length
          ? "completed job status snapshot; unknown timestamps remain unmeasured"
          : "partial; job statuses may still be queued or in progress",
    },
    counts: {
      jobs: normalizedJobs.length,
      completed: completed,
      skipped,
      queueUnknown: normalizedJobs.length - queues.length,
      executionUnknown: normalizedJobs.length - completedExecutions.length,
      completedExecutionUnknown,
    },
    aggregates: {
      queueSeconds: percentileSummary(queues),
      completedExecutionSeconds: percentileSummary(completedExecutions),
      summedCompletedJobElapsedSeconds: {
        value:
          completedExecutions.length === 0
            ? null
            : round(completedDurationSumSeconds),
        knownCount: completedExecutions.length,
        unknownCount: completedExecutionUnknown,
        label:
          "sum of known completed job elapsed durations; incomplete when timestamps are unknown; not CPU time, billing, or workflow wall time",
      },
    },
    jobs: normalizedJobs,
    stepCostInterpretation:
      "Matched install/artifact steps by step name; these are not total artifact transfer costs.",
    stepCosts: costs,
  };
}

function normalizeJob(job) {
  const steps = Array.isArray(job.steps) ? job.steps.map(normalizeStep) : [];
  const startedStatus = ["in_progress", "completed"].includes(job.status);
  // GitHub can complete an unassigned job with created_at as its started_at.
  const unassigned =
    startedStatus &&
    job.runner_id === 0 &&
    !job.runner_name &&
    steps.length === 0;
  const unmeasured =
    job.conclusion === "skipped"
      ? "job was skipped"
      : unassigned
        ? "job runner start was not observed"
        : null;
  const queue = unmeasured
    ? unknownDuration(unmeasured)
    : !startedStatus
      ? unknownDuration("job start is not established by its status")
      : duration(job.created_at, job.started_at);
  const execution = unmeasured
    ? unknownDuration(unmeasured)
    : job.status === "completed"
      ? duration(job.started_at, job.completed_at)
      : unknownDuration("job is not completed");
  return {
    id: job.id,
    url: stringOrNull(job.html_url),
    name: job.name,
    workflowName: stringOrNull(job.workflow_name),
    runnerId: Number.isSafeInteger(job.runner_id) ? job.runner_id : null,
    status: job.status,
    conclusion: stringOrNull(job.conclusion),
    createdAt: stringOrNull(job.created_at),
    startedAt: stringOrNull(job.started_at),
    completedAt: stringOrNull(job.completed_at),
    queue,
    execution,
    steps,
  };
}

function normalizeStep(step) {
  if (
    typeof step !== "object" ||
    step === null ||
    Array.isArray(step) ||
    typeof step.name !== "string"
  )
    throw new Error("GitHub jobs API contains a malformed job step");
  const skipped = step.conclusion === "skipped";
  const cost = skipped
    ? undefined
    : STEP_COSTS.find(
        ({ pattern, names }) =>
          names?.has(step.name) || pattern.test(step.name),
      );
  return {
    name: step.name,
    conclusion: skipped ? "skipped" : stringOrNull(step.conclusion),
    costKey: cost?.key ?? null,
    duration: skipped
      ? unknownDuration("step was skipped")
      : step.status !== undefined && step.status !== "completed"
        ? unknownDuration("step is not completed")
        : duration(step.started_at, step.completed_at),
  };
}

function duration(startValue, endValue) {
  if (typeof startValue !== "string" || typeof endValue !== "string")
    return unknownDuration("timestamp unavailable");
  const start = parseGitHubTimestamp(startValue);
  const end = parseGitHubTimestamp(endValue);
  if (!Number.isFinite(start) || !Number.isFinite(end))
    return unknownDuration("invalid timestamp");
  const milliseconds = end - start;
  if (!Number.isFinite(milliseconds) || milliseconds < 0)
    return unknownDuration("timestamps out of order");
  return { seconds: round(milliseconds / 1_000), reason: null };
}

function unknownDuration(reason) {
  return { seconds: null, reason };
}

function percentileSummary(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const count = sorted.length;
  const rank = (percentile) =>
    count === 0 ? null : round(sorted[Math.ceil(percentile * count) - 1]);
  return { count, p50: rank(0.5), p95: rank(0.95), unit: "seconds" };
}

function round(value) {
  return Math.round(value * 1_000) / 1_000;
}

function stringOrNull(value) {
  return typeof value === "string" ? value : null;
}

async function appendSummary(summaryPath, report, rawPath, reportPath) {
  await mkdir(dirname(summaryPath), { recursive: true });
  const rows = [
    ["Queue", report.aggregates.queueSeconds],
    ["Completed execution", report.aggregates.completedExecutionSeconds],
  ]
    .map(
      ([label, item]) =>
        `| ${label} | ${display(item.p50)} | ${display(item.p95)} | ${String(item.count)} |`,
    )
    .join("\n");
  const jobRows = report.jobs
    .map(
      (job) =>
        `| ${escapeCell(job.name)} | ${job.status} | ${job.conclusion ?? "unknown"} | ${display(job.queue.seconds)} | ${job.queue.seconds === null ? job.queue.reason : ""} | ${display(job.execution.seconds)} | ${job.execution.seconds === null ? job.execution.reason : ""} |`,
    )
    .join("\n");
  const costRows = STEP_COSTS.map(({ key }) => {
    const samples = report.stepCosts[key];
    const { count, p50 } = percentileSummary(
      samples
        .map(({ duration }) => duration.seconds)
        .filter((value) => value !== null),
    );
    return `| ${key} | ${String(samples.length)} | ${display(p50)} | ${samples.length - count} |`;
  }).join("\n");
  const text = [
    "### CI job timing snapshot",
    "",
    `Observed at ${report.run.observedAt} for run ${String(report.run.runId)}, attempt ${String(report.run.runAttempt)}. This is a point-in-time snapshot of fetched jobs. Queue starts at job creation and excludes preceding dependency waiting. Missing, queued, in-progress, invalid, or out-of-order timestamps are reported as unknown. Elapsed durations are not CPU time or billing data.`,
    "",
    `Fetched ${String(report.counts.jobs)} jobs; ${String(report.counts.completed)} are completed (${String(report.counts.skipped)} skipped); ${String(report.counts.queueUnknown)} queue durations and ${String(report.counts.executionUnknown)} execution durations (${String(report.counts.completedExecutionUnknown)} for non-skipped completed jobs) are unknown.`,
    "",
    "| Metric | p50 (s) | p95 (s) | Samples |",
    "| --- | ---: | ---: | ---: |",
    rows,
    "",
    "| Job | Status | Conclusion | Queue (s) | Queue detail | Execution (s) | Execution detail |",
    "| --- | --- | --- | ---: | --- | ---: | --- |",
    jobRows,
    "",
    `Sum of known completed job elapsed durations: **${display(report.aggregates.summedCompletedJobElapsedSeconds.value)} s** across ${String(report.aggregates.summedCompletedJobElapsedSeconds.knownCount)} known and ${String(report.aggregates.summedCompletedJobElapsedSeconds.unknownCount)} unknown jobs; this is not CPU time, billing, or workflow wall time.`,
    "",
    "Matched install/artifact steps by name; these are not total artifact transfer costs.",
    "",
    "| Matched step group | Samples | p50 (s) | Unknown |",
    "| --- | ---: | ---: | ---: |",
    costRows,
    "",
    `Reports: \`${rawPath}\`, \`${reportPath}\`.`,
    "",
  ].join("\n");
  await writeFile(summaryPath, text, { encoding: "utf8", flag: "a" });
}

function display(value) {
  return value === null ? "unknown" : String(value);
}

function escapeCell(value) {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const result = await collectJobTimings({
      repository: process.env.CI_REPOSITORY,
      runId: process.env.CI_TIMING_RUN_ID,
      runAttempt: process.env.CI_TIMING_RUN_ATTEMPT,
      outputDirectory: process.env.CI_JOB_TIMINGS_DIRECTORY ?? OUTPUT_DIRECTORY,
      summaryPath: process.env.GITHUB_STEP_SUMMARY,
    });
    process.stdout.write(
      `Wrote ${result.report.jobs.length} job timing records to ${result.reportPath}\n`,
    );
  } catch (cause) {
    process.stderr.write(
      `CI timing telemetry failed: ${cause instanceof Error ? cause.message : String(cause)}\n`,
    );
    process.exitCode = 1;
  }
}
