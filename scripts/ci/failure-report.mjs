import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  classifyFailureWithBlobLookup,
  diagnosticPaths,
  isEligibleMainRun,
  isFailedConclusion,
  pullRequestBaseSha,
  readStaticCheckArtifact,
  safeSha,
  selectStaticCheckArtifact,
  STATIC_EVIDENCE_ARTIFACTS,
  staticCheckArtifactName,
  validRepoPath,
} from "./artifacts.mjs";
import {
  createGhApiRequest,
  sameGitHubRepository,
  parseGitHubTimestamp,
} from "./github-api.mjs";
import { parseAttemptJobs, validateAttemptJobPages } from "./job-timings.mjs";
import { summaryTextLine } from "./summary-text.mjs";
import { isGitHubId, normalizeWorkflowRun } from "./workflow-run.mjs";

const OUTPUT_DIRECTORY = join(".cache", "ci-failures");
const BATCH_DIRECTORY = join(".cache", "ci-job-timings");
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const JOB_PAGE_SIZE = 100;
const MAX_FAILED_RUNS = 20;
const PR_LOOKUP_CONCURRENCY = 2;
const MAX_MAIN_CANDIDATES = 5;
const MAX_MAIN_RUN_LOOKUPS = 100;
const MAX_PATHS_PER_COMPARISON = 50;
const MAX_API_REQUESTS = 250;

export async function reportCiFailures({
  repository,
  defaultBranch,
  batchManifest,
  failureIndex,
  api,
  outputDirectory = OUTPUT_DIRECTORY,
  summaryPath,
  observedAt = new Date().toISOString(),
}) {
  validateRepository(repository);
  if (typeof defaultBranch !== "string" || defaultBranch.length === 0)
    throw new Error("defaultBranch is required");
  if (
    !batchManifest ||
    !sameGitHubRepository(batchManifest.repository, repository) ||
    !Array.isArray(batchManifest.runs)
  )
    throw new Error("timing manifest repository or runs are invalid");

  const sampledFailures = batchManifest.runs.filter(
    (entry) =>
      entry.workflow === "CI" &&
      entry.status === "collected" &&
      isFailedConclusion(entry.conclusion),
  );
  const failuresByAttempt = new Map();
  for (const entry of [...sampledFailures, ...(failureIndex?.runs ?? [])]) {
    const key = `${entry.id}:${entry.runAttempt}`;
    if (!failuresByAttempt.has(key)) failuresByAttempt.set(key, entry);
  }
  const failedRuns = [...failuresByAttempt.values()].sort(
    (left, right) =>
      (Date.parse(right.createdAt ?? "") || 0) -
      (Date.parse(left.createdAt ?? "") || 0),
  );
  const prRuns = failedRuns.filter((entry) => entry.event === "pull_request");
  const candidates = prRuns.slice(0, MAX_FAILED_RUNS);
  const mainEntries =
    candidates.length === 0
      ? []
      : failedRuns.filter(
          (entry) =>
            entry.headBranch === defaultBranch &&
            ["push", "schedule", "workflow_dispatch"].includes(entry.event),
        );
  const lookupRun = verifiedRunLookup(repository, api);
  const mainCandidates = [];
  for (const entry of mainEntries.slice(0, MAX_MAIN_RUN_LOOKUPS)) {
    try {
      const run = await lookupRun(entry);
      if (isEligibleMainRun(run, defaultBranch, repository))
        mainCandidates.push({
          run,
          getEvidence: mainEvidenceLookup(repository, api, entry, run),
        });
      if (mainCandidates.length === MAX_MAIN_CANDIDATES) break;
    } catch {
      // Unverified metadata cannot consume the eligible-main candidate budget.
    }
  }
  const entries = await analyzeCandidates({
    candidates,
    lookupRun,
    repository,
    defaultBranch,
    mainCandidates,
    api,
  });
  const report = {
    version: 1,
    observedAt,
    repository,
    defaultBranch,
    informationalOnly: true,
    gateEffect: "none; this report never changes CI conclusions",
    boundedInput: {
      candidateRuns: candidates.length,
      limit: MAX_FAILED_RUNS,
      mainCandidateLimit: MAX_MAIN_CANDIDATES,
      mainCandidateRuns: mainCandidates.length,
      mainRunLookupLimit: MAX_MAIN_RUN_LOOKUPS,
      failureIndex: failureIndex
        ? {
            indexedRuns: failureIndex.runs.length,
            truncated: failureIndex.truncated,
            errors: failureIndex.errors,
          }
        : null,
      manifestTruncated:
        prRuns.length > MAX_FAILED_RUNS ||
        batchManifest.truncation?.length > 0 ||
        batchManifest.selection?.exhaustive === false ||
        batchManifest.coverage?.exhaustive === false,
    },
    counts: Object.fromEntries(
      ["matching-main-diagnostics", "unknown"].map((category) => [
        category,
        entries.filter((item) => item.classification === category).length,
      ]),
    ),
    failures: entries,
  };
  await writeFailureReport(report, outputDirectory, summaryPath);
  return report;
}

async function analyzeCandidates({
  candidates,
  lookupRun,
  repository,
  defaultBranch,
  mainCandidates,
  api,
}) {
  const entries = [];
  for (let i = 0; i < candidates.length; i += PR_LOOKUP_CONCURRENCY) {
    const batch = candidates.slice(i, i + PR_LOOKUP_CONCURRENCY);
    const snapshots = await Promise.allSettled(
      batch.map(async (entry) => {
        const run = await lookupRun(entry);
        const jobs = await api.getJobs(repository, entry.id, entry.runAttempt);
        return { run, jobs };
      }),
    );
    for (const [index, snapshot] of snapshots.entries()) {
      const entry = batch[index];
      try {
        if (snapshot.status === "rejected") throw snapshot.reason;
        entries.push(
          ...(await analyzeFailedRun({
            repository,
            defaultBranch,
            entry,
            ...snapshot.value,
            mainCandidates,
            api,
          })),
        );
      } catch (error) {
        entries.push({
          runId: entry.id,
          runAttempt: entry.runAttempt,
          classification: "unknown",
          reason: errorCode(error),
        });
      }
    }
  }
  return entries;
}

async function analyzeFailedRun({
  repository,
  defaultBranch,
  entry,
  run,
  jobs,
  mainCandidates,
  api,
}) {
  if (jobs.some((job) => !hasJobIdentity(job, entry)))
    throw new Error("workflow_job_identity_mismatch");
  const ambiguous = ambiguousJobNames(jobs);
  const failedJobs = jobs.filter(
    (job) => job.status === "completed" && isFailedConclusion(job.conclusion),
  );
  if (failedJobs.length === 0)
    return [
      {
        runId: entry.id,
        runAttempt: entry.runAttempt,
        classification: "unknown",
        reason: "failed_jobs_not_present_in_api_snapshot",
      },
    ];
  const failures = [];
  for (const job of failedJobs) {
    let classification;
    try {
      if (ambiguous.has(job.name)) throw new Error("ambiguous_job_name");
      classification = await attributeToMain({
        repository,
        defaultBranch,
        run,
        job,
        mainCandidates,
        api,
      });
    } catch (error) {
      classification = outcome("unknown", errorCode(error));
    }
    failures.push({
      runId: entry.id,
      runAttempt: entry.runAttempt,
      runHead: safeSha(run.head_sha),
      event: run.event ?? null,
      job: job.name,
      conclusion: job.conclusion,
      ...classification,
    });
  }
  return failures;
}

async function attributeToMain({
  repository,
  defaultBranch,
  run,
  job,
  mainCandidates,
  api,
}) {
  const baseSha = pullRequestBaseSha(run, repository);
  let result = outcome("unknown", "no_matching_verified_main_failure");
  if (baseSha === null || mainCandidates.length === 0) return result;
  const evidence = await api.getStaticEvidence(repository, run, job);
  if (evidence === null) return result;
  if (evidence.diagnostics.length === 0)
    return outcome("unknown", "structured_diagnostics_missing_or_invalid");
  const paths = [...new Set(evidence.diagnostics.flatMap(diagnosticPaths))];
  if (paths.length > MAX_PATHS_PER_COMPARISON)
    return outcome("unknown", "diagnostic_path_limit_exceeded");
  const candidateFailures = [];
  for (const candidate of mainCandidates) {
    try {
      const main = await compareCandidate({
        repository,
        defaultBranch,
        run,
        job,
        evidence,
        paths,
        baseSha,
        candidate,
        api,
      });
      if (main !== null) result = main;
      if (main?.classification === "matching-main-diagnostics") break;
    } catch (error) {
      candidateFailures.push({
        runId: candidate.run.id,
        runAttempt: candidate.run.run_attempt,
        reason: errorCode(error),
      });
    }
  }
  return {
    ...result,
    ...(candidateFailures.length > 0 ? { candidateFailures } : {}),
  };
}

async function compareCandidate({
  repository,
  defaultBranch,
  run,
  job,
  evidence,
  paths,
  baseSha,
  candidate,
  api,
}) {
  const mainRun = candidate.run;
  const main = await candidate.getEvidence(job.name);
  if (!main?.evidence) return null;
  const { job: mainJob, evidence: mainEvidence } = main;
  return classifyFailureWithBlobLookup(
    {
      repository,
      defaultBranch,
      run,
      job,
      diagnostics: evidence.diagnostics,
      context: evidence.context,
      mainRun,
      mainJob,
      mainDiagnostics: mainEvidence.diagnostics,
      mainContext: mainEvidence.context,
      async verifySource() {
        const ancestry = await api.getAncestry(
          repository,
          mainRun.head_sha,
          baseSha,
        );
        const executionSourcesVerified =
          (await api.verifyExecutionSource(
            repository,
            run,
            evidence.context,
          )) &&
          (await api.verifyExecutionSource(
            repository,
            mainRun,
            mainEvidence.context,
          ));
        return { executionSourcesVerified, ancestry };
      },
    },
    () => api.getBlobIdentity(repository, mainRun.head_sha, baseSha, paths),
  );
}

// Static artifacts are addressed by name and attempt, so even successful siblings matter.
function ambiguousJobNames(jobs) {
  const seen = new Set();
  const repeated = new Set();
  for (const { name } of jobs) {
    if (seen.has(name)) repeated.add(name);
    seen.add(name);
  }
  return repeated;
}

// Each verified main run/attempt owns its lazy jobs and parsed evidence for this
// report only. Cache nulls and rejected reads too; retries cannot spend the budget
// repeatedly on an immutable observation that was unavailable or invalid.
function mainEvidenceLookup(repository, api, entry, run) {
  let jobs;
  const evidence = new Map();
  return (name) => {
    jobs ??= Promise.resolve().then(async () => {
      const items = await api.getJobs(repository, entry.id, entry.runAttempt);
      if (items.some((item) => !hasJobIdentity(item, entry))) return [];
      const ambiguous = ambiguousJobNames(items);
      return items.filter((item) => !ambiguous.has(item.name));
    });
    if (!evidence.has(name))
      evidence.set(
        name,
        jobs.then(async (items) => {
          const job = items.find(
            (item) =>
              item.name === name &&
              item.status === "completed" &&
              isFailedConclusion(item.conclusion),
          );
          if (!job) return null;
          return {
            job,
            evidence: await api.getStaticEvidence(repository, run, job),
          };
        }),
      );
    return evidence.get(name);
  };
}

function verifiedRunLookup(repository, api) {
  const runs = new Map();
  return (entry) => {
    const key = `${positiveId(entry.id)}:${positiveId(entry.runAttempt)}`;
    if (!runs.has(key))
      runs.set(
        key,
        Promise.resolve().then(async () => {
          const run = normalizeWorkflowRun(
            await api.getRun(repository, entry.id, entry.runAttempt),
          );
          if (!hasRunIdentity(run, entry))
            throw new Error("workflow_run_identity_mismatch");
          return run;
        }),
      );
    return runs.get(key);
  };
}

function hasRunIdentity(run, entry) {
  return (
    isGitHubId(run?.id) &&
    isGitHubId(run.run_attempt) &&
    String(run.id) === String(entry.id) &&
    Number(run.run_attempt) === Number(entry.runAttempt) &&
    run.workflowPath?.file === ".github/workflows/ci.yml"
  );
}
function hasJobIdentity(job, entry) {
  return (
    isGitHubId(job?.run_id) &&
    isGitHubId(job.run_attempt) &&
    String(job.run_id) === String(entry.id) &&
    Number(job.run_attempt) === Number(entry.runAttempt)
  );
}

export function createGitHubApi({
  token = process.env.GH_TOKEN,
  fetchImpl = fetch,
  apiRequest = createGhApiRequest(),
  collectedJobsDirectory,
} = {}) {
  if (!token) throw new Error("GH_TOKEN is required");
  const budget = { requests: 0, startedAt: Date.now(), limitMs: 60_000 };
  const request = async (endpoint) => {
    if (budget.requests >= MAX_API_REQUESTS)
      throw new Error("github_api_request_budget_exhausted");
    budget.requests += 1;
    return await apiRequest("GET", endpoint, budget);
  };
  const comparisons = new Map();
  const commits = new Map();
  const blobs = new Map();
  const blobAt = (repository, ref, path) => {
    if (safeSha(ref) === null)
      return getContentBlobSha(repository, ref, path, request);
    const key = JSON.stringify([repository, ref, path]);
    const existing = blobs.get(key);
    if (existing) return existing;
    const pending = getContentBlobSha(repository, ref, path, request).catch(
      (error) => {
        blobs.delete(key);
        throw error;
      },
    );
    blobs.set(key, pending);
    return pending;
  };
  return {
    async listRecentFailures(repository, createdAfter, defaultBranch) {
      validateRepository(repository);
      const cutoff = parseGitHubTimestamp(createdAfter);
      if (!Number.isFinite(cutoff))
        throw new Error("invalid_failure_index_cutoff");
      const runs = [];
      const indexed = new Set();
      const errors = [];
      let truncated = false;
      const filter = encodeURIComponent(`>=${new Date(cutoff).toISOString()}`);
      const overflow = new Set();
      const readPage = async (conclusion, branch) => {
        const scope = branch ? `&branch=${encodeURIComponent(branch)}` : "";
        try {
          const page = await request(
            `repos/${repository}/actions/workflows/ci.yml/runs?status=${conclusion}&created=${filter}&exclude_pull_requests=true&per_page=100&page=1${scope}`,
          );
          if (!Array.isArray(page.workflow_runs))
            throw new Error("failure_listing_malformed");
          if (
            page.workflow_runs.length > 100 ||
            page.total_count !== page.workflow_runs.length
          )
            truncated = true;
          if (
            !branch &&
            page.workflow_runs.length === 100 &&
            page.total_count > 100
          )
            overflow.add(conclusion);
          for (const raw of page.workflow_runs.slice(0, 100)) {
            if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
              truncated = true;
              continue;
            }
            const run = normalizeWorkflowRun(raw);
            if (
              run.workflowPath?.file !== ".github/workflows/ci.yml" ||
              !sameGitHubRepository(run.repository?.full_name, repository) ||
              run.status !== "completed" ||
              run.conclusion !== conclusion ||
              !isGitHubId(run.id) ||
              !isGitHubId(run.run_attempt) ||
              !(parseGitHubTimestamp(run.created_at) >= cutoff)
            ) {
              truncated = true;
              continue;
            }
            const onDefaultBranch =
              defaultBranch &&
              isEligibleMainRun(run, defaultBranch, repository);
            if (branch && !onDefaultBranch) continue;
            const key = `${run.id}:${run.run_attempt}`;
            if (indexed.has(key)) {
              truncated = true;
              continue;
            }
            indexed.add(key);
            if (onDefaultBranch && !branch) overflow.delete(conclusion);
            runs.push({
              id: run.id,
              runAttempt: Number(run.run_attempt),
              workflow: "CI",
              event: typeof run.event === "string" ? run.event : null,
              headBranch:
                typeof run.head_branch === "string" ? run.head_branch : null,
              conclusion,
              status: "indexed",
              createdAt: run.created_at,
            });
          }
        } catch (error) {
          errors.push({ conclusion, reason: errorCode(error) });
          truncated = true;
        }
      };
      for (const conclusion of ["failure", "timed_out"])
        await readPage(conclusion);
      if (defaultBranch && overflow.size > 0) {
        for (const conclusion of overflow)
          await readPage(conclusion, defaultBranch);
      }
      return { runs, truncated, errors };
    },
    async getRun(repository, id, attempt) {
      return await request(
        `repos/${repository}/actions/runs/${positiveId(id)}/attempts/${positiveId(attempt)}`,
      );
    },
    async getJobs(repository, id, attempt) {
      const runId = positiveId(id);
      const runAttempt = positiveId(attempt);
      const identity = { runId: Number(runId), runAttempt: Number(runAttempt) };
      const validation = { requireTotalCount: true, requireJobIds: true };
      if (collectedJobsDirectory) {
        const path = join(
          collectedJobsDirectory,
          `${runId}-${runAttempt}`,
          "jobs.json",
        );
        try {
          const jobs = parseAttemptJobs(
            await readBoundedFile(path),
            identity,
            validation,
          );
          if (
            jobs.every((job) => job.status === "completed") &&
            jobs.some((job) => isFailedConclusion(job.conclusion))
          )
            return jobs;
        } catch {
          // Missing or invalid collector output falls back to the live attempt.
        }
      }
      const pages = [];
      let bytes = 0;
      let count = 0;
      let total;
      for (;;) {
        const page = await request(
          `repos/${repository}/actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=${JOB_PAGE_SIZE}&page=${pages.length + 1}`,
        );
        if (!Array.isArray(page?.jobs) || page.jobs.length > JOB_PAGE_SIZE)
          throw new Error("job_list_incomplete_or_malformed");
        bytes += Buffer.byteLength(JSON.stringify(page));
        if (bytes > MAX_JSON_BYTES) throw new Error("job_list_too_large");
        pages.push(page);
        count += page.jobs.length;
        total ??= page.total_count;
        if (
          page.jobs.length < JOB_PAGE_SIZE ||
          !Number.isSafeInteger(total) ||
          page.total_count !== total ||
          count >= total
        )
          break;
      }
      return validateAttemptJobPages(pages, identity, validation);
    },
    async getStaticEvidence(repository, run, job) {
      const artifactName = STATIC_EVIDENCE_ARTIFACTS[job.name];
      const attemptName = staticCheckArtifactName(
        artifactName,
        run.run_attempt,
      );
      if (attemptName === null) return null;
      const page = await request(
        `repos/${repository}/actions/runs/${positiveId(run.id)}/artifacts?per_page=1&name=${encodeURIComponent(attemptName)}`,
      );
      const artifact = selectStaticCheckArtifact(
        page,
        run,
        run.run_attempt,
        artifactName,
      );
      if (!artifact) return null;
      return await readStaticCheckArtifact({
        repository,
        artifactId: artifact.id,
        token,
        fetchImpl,
      });
    },
    async getAncestry(repository, ancestor, descendant) {
      const from = safeSha(ancestor);
      const to = safeSha(descendant);
      const endpoint = `repos/${repository}/compare/${from}...${to}`;
      if (comparisons.has(endpoint)) return { ...comparisons.get(endpoint) };
      const comparison = await request(endpoint);
      const result = {
        status: comparison.status,
        mergeBaseSha: safeSha(comparison.merge_base_commit?.sha),
      };
      if (
        from &&
        to &&
        result.mergeBaseSha &&
        typeof result.status === "string"
      )
        comparisons.set(endpoint, { ...result });
      return result;
    },
    async verifyExecutionSource(repository, run, context) {
      const sourceSha = safeSha(context.sourceSha);
      if (!sourceSha) return false;
      const pr =
        run.event === "pull_request"
          ? pullRequestBaseSha(run, repository)
          : null;
      if (
        run.event === "pull_request" &&
        (pr === null || context.prHeadSha !== run.head_sha)
      )
        return false;
      const endpoint = `repos/${repository}/commits/${sourceSha}`;
      if (!commits.has(endpoint)) {
        const commit = await request(endpoint);
        if (safeSha(commit.sha) !== sourceSha) return false;
        const parents =
          Array.isArray(commit.parents) && commit.parents.length === 2
            ? commit.parents.map((parent) => safeSha(parent?.sha))
            : [];
        if (
          sourceSha !== run.head_sha &&
          (parents.length !== 2 || parents.includes(null))
        )
          return false;
        commits.set(endpoint, parents);
      }
      if (sourceSha === run.head_sha) return true;
      const parents = commits.get(endpoint);
      return pr !== null && parents[0] === pr && parents[1] === run.head_sha;
    },
    async getBlobIdentity(repository, ancestor, descendant, paths) {
      const result = {};
      for (const path of paths) {
        if (!validRepoPath(path)) continue;
        const [left, right] = await Promise.all([
          blobAt(repository, ancestor, path),
          blobAt(repository, descendant, path),
        ]);
        result[path] = left === right;
        if (left !== right) break;
      }
      return result;
    },
  };
}

async function getContentBlobSha(repository, ref, path, request) {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const value = await request(
    `repos/${repository}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
  );
  const sha = safeSha(value?.sha);
  if (value?.type !== "file" || sha === null)
    throw new Error("github_content_blob_identity_unavailable");
  return sha;
}

function outcome(classification, reason) {
  return { classification, reason };
}
function validateRepository(value) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(value)
  )
    throw new Error("repository must be owner/name");
}
function positiveId(value) {
  if (!isGitHubId(value))
    throw new Error(
      "GitHub run and attempt IDs must be positive safe integers",
    );
  return String(Number(value));
}
function errorCode(error) {
  return error instanceof Error ? error.message.slice(0, 160) : "unknown_error";
}

async function writeFailureReport(
  report,
  outputDirectory = OUTPUT_DIRECTORY,
  summaryPath,
) {
  await mkdir(outputDirectory, { recursive: true });
  const jsonPath = join(outputDirectory, "report.json");
  const markdownPath = join(outputDirectory, "report.md");
  const matchedDiagnostics = report.failures.filter(
    (item) => item.classification === "matching-main-diagnostics",
  );
  const lines = [
    "# CI failure attribution",
    "",
    "Informational only. This report never changes a CI conclusion or required gate.",
    "",
    `Observed ${report.observedAt}; ${String(matchedDiagnostics.length)} of ${String(report.failures.length)} failure reports contain supported diagnostics matching a failed static task on an ancestor main revision. This does not attribute other failures in the same job. Unknown means evidence was incomplete or did not match.`,
    "",
  ];
  const index = report.boundedInput.failureIndex;
  if (index) {
    lines.push(
      `Live failure listing selected ${String(index.indexedRuns)} attempts.${index.truncated ? " The live listing was partial." : ""}`,
      ...index.errors.map(
        ({ conclusion, reason }) =>
          `- Failure listing (${conclusion}): ${reason}.`,
      ),
      "",
    );
  }
  for (const item of report.failures)
    lines.push(
      `- Run ${item.runId} attempt ${item.runAttempt}${item.job ? `, ${item.job}` : ""}: **${item.classification}** — ${item.reason}.`,
    );
  if (report.failures.length === 0)
    lines.push("- No eligible failed CI attempts reached analysis.");
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  const markdown = `${lines.map(summaryTextLine).join("\n")}\n`;
  await writeFile(markdownPath, markdown, "utf8");
  if (summaryPath) await appendFile(summaryPath, markdown, "utf8");
  return { jsonPath, markdownPath };
}

async function main() {
  const repository = process.env.CI_REPOSITORY;
  const defaultBranch = process.env.CI_DEFAULT_BRANCH;
  const batchPath =
    process.env.CI_TIMING_MANIFEST ??
    join(BATCH_DIRECTORY, "batch-manifest.json");
  const batchManifest = JSON.parse(await readBoundedFile(batchPath));
  const api = createGitHubApi({
    collectedJobsDirectory: process.env.CI_COLLECTED_JOBS_DIRECTORY,
  });
  const createdAfter = batchManifest.selection?.createdAfter;
  const failureIndex =
    typeof createdAfter === "string" &&
    Number.isFinite(parseGitHubTimestamp(createdAfter))
      ? await api.listRecentFailures(repository, createdAfter, defaultBranch)
      : undefined;
  await reportCiFailures({
    repository,
    defaultBranch,
    batchManifest,
    failureIndex,
    api,
    outputDirectory: process.env.CI_FAILURES_DIRECTORY ?? OUTPUT_DIRECTORY,
    summaryPath: process.env.GITHUB_STEP_SUMMARY,
  });
}
async function readBoundedFile(path) {
  const bytes = await readFile(path);
  if (bytes.byteLength > MAX_JSON_BYTES)
    throw new Error("timing manifest exceeds size limit");
  return bytes.toString("utf8");
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
