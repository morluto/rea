import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validateAttemptJobPages } from "./job-timings.mjs";
import { isGitHubId, isRecent, normalizeWorkflowRun } from "./workflow-run.mjs";
import {
  isGhRateLimitError,
  parseGitHubTimestamp,
  sameGitHubRepository,
} from "./github-api.mjs";

const execFileAsync = promisify(execFile);
const TIER_EVENTS = ["push", "schedule", "workflow_dispatch"];
const TIER_PROFILES = {
  fast: { artifactName: "test-timings-fast", events: TIER_EVENTS },
  full: { artifactName: "test-timings-full", events: TIER_EVENTS },
};
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CANDIDATES = 5;
const RECENT_SCHEDULES = 12;
const ARTIFACT_PAGE_SIZE = 100;
const SUCCESSFUL_RUN_PAGE_SIZE = 100;
const MAX_SUCCESSFUL_RUN_PAGES = 3;
const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const EMPTY_SELECTION = { runIds: [], artifactName: "" };
const newestArtifactFirst = (left, right) =>
  Date.parse(right.created_at) - Date.parse(left.created_at);

async function findTimingRuns({
  repository,
  branch,
  repositoryId,
  tier,
  testMode,
  now = Date.now(),
}) {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? "") ||
    !branch ||
    !isGitHubId(repositoryId)
  )
    return EMPTY_SELECTION;
  const profile = Object.hasOwn(TIER_PROFILES, tier)
    ? TIER_PROFILES[tier]
    : null;
  if (!profile) return EMPTY_SELECTION;
  const deadline = Date.now() + 20_000;
  let rateLimited = false;
  const api = async (...arguments_) => {
    if (rateLimited) throw new Error("github_api_rate_limited");
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      throw new Error("Timing history lookup budget exhausted");
    try {
      const { stdout } = await execFileAsync(
        "gh",
        ["api", "--method", "GET", ...arguments_],
        {
          encoding: "utf8",
          timeout: Math.min(10_000, remaining),
          maxBuffer: 4 * 1024 * 1024,
        },
      );
      return JSON.parse(stdout);
    } catch (cause) {
      rateLimited ||= isGhRateLimitError(cause);
      throw cause;
    }
  };
  const { artifactName, events } = profile;
  const runIds = await verifyTimingRuns({
    api,
    pages: timingArtifactPages({
      api,
      repository,
      repositoryId,
      branch,
      artifactName,
      now,
    }),
    branch,
    events,
    limit: tier === "fast" && testMode !== "full" ? 1 : 3,
    now,
    repository,
  });
  return runIds.length ? { runIds, artifactName } : EMPTY_SELECTION;
}

async function* timingArtifactPages({
  api,
  repository,
  repositoryId,
  branch,
  artifactName,
  now,
}) {
  let listed = 0;
  const seenArtifacts = new Set();
  for (let page = 1; ; page += 1) {
    let listing;
    try {
      listing = await api(
        `repos/${repository}/actions/artifacts`,
        "-f",
        `name=${artifactName}`,
        "-F",
        `per_page=${ARTIFACT_PAGE_SIZE}`,
        "-F",
        `page=${page}`,
      );
      if (!Array.isArray(listing?.artifacts))
        throw new Error("Missing timing artifact inventory");
    } catch (cause) {
      if (page === 1) throw cause;
      break;
    }
    const { artifacts, total_count } = listing;
    listed += artifacts.length;
    yield artifacts
      .filter((artifact) => {
        const lineage = artifact?.workflow_run;
        const recent = isRecent(artifact?.created_at, now, MAX_AGE_MS);
        return (
          artifact?.name === artifactName &&
          artifact?.expired === false &&
          recent &&
          isGitHubId(lineage?.id) &&
          isGitHubId(lineage?.repository_id) &&
          isGitHubId(lineage?.head_repository_id) &&
          lineage.repository_id === lineage.head_repository_id &&
          lineage.repository_id === Number(repositoryId) &&
          typeof lineage.head_sha === "string" &&
          COMMIT_SHA.test(lineage.head_sha) &&
          lineage.head_branch === branch
        );
      })
      .filter(({ id, workflow_run: lineage }) => {
        if (!isGitHubId(id)) return true;
        const key = `${String(lineage.id)}:${String(id)}`;
        if (seenArtifacts.has(key)) return false;
        seenArtifacts.add(key);
        return true;
      })
      .sort(newestArtifactFirst);
    if (
      artifacts.length < ARTIFACT_PAGE_SIZE ||
      (Number.isSafeInteger(total_count) && listed === total_count)
    )
      break;
  }
}

async function publishedInAttempt(api, repository, run, artifact) {
  let jobs;
  try {
    const pages = await api(
      `repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`,
      "-F",
      "per_page=100",
      "--paginate",
      "--slurp",
    );
    jobs = validateAttemptJobPages(
      pages,
      { runId: run.id, runAttempt: run.run_attempt },
      { requireTotalCount: true, requireJobIds: true },
    );
  } catch {
    return false;
  }

  const producers = jobs.filter((job) => job?.name === "Portable tests");
  if (producers.length !== 1) return false;
  const [producer] = producers;
  if (
    producer.head_sha !== run.head_sha ||
    producer.status !== "completed" ||
    producer.conclusion !== "success" ||
    !Array.isArray(producer.steps)
  )
    return false;

  const uploads = producer.steps.filter(
    (step) => step?.name === "Publish successful timing history",
  );
  if (uploads.length !== 1 || uploads[0].conclusion !== "success") return false;
  const upload = uploads[0];
  const created = parseGitHubTimestamp(artifact.created_at);
  return (
    created >= parseGitHubTimestamp(upload.started_at) &&
    created <= parseGitHubTimestamp(upload.completed_at) &&
    producer.steps.some(
      (step) =>
        step?.name === "Require successful test shards" &&
        step.conclusion === "success",
    )
  );
}

async function listRuns({ api, repository, branch }, filter, size, page = 1) {
  try {
    const { workflow_runs: runs } = await api(
      `repos/${repository}/actions/workflows/ci.yml/runs`,
      "-f",
      `branch=${branch}`,
      "-f",
      filter,
      "-F",
      `per_page=${size}`,
      "-F",
      `page=${page}`,
    );
    return Array.isArray(runs) ? runs : [];
  } catch {
    return [];
  }
}

function timingVerifier({ api, branch, events, now, repository }) {
  const eligible = (run, artifact) =>
    isRecent(run?.created_at, now, MAX_AGE_MS) &&
    run.id === artifact.workflow_run.id &&
    run.head_sha === artifact.workflow_run.head_sha &&
    run.status === "completed" &&
    run.workflowPath?.file === ".github/workflows/ci.yml" &&
    events.includes(run.event) &&
    run.head_branch === branch &&
    sameGitHubRepository(run.head_repository?.full_name, repository) &&
    (run.conclusion === "success" ||
      (["failure", "cancelled", "timed_out"].includes(run.conclusion) &&
        isGitHubId(run.run_attempt)));
  const accepted = new Set();
  const verify = async (run, artifact) => {
    if (!eligible(run, artifact)) return;
    if (
      run.conclusion === "success" ||
      (await publishedInAttempt(api, repository, run, artifact))
    )
      accepted.add(run.id);
  };
  return { eligible, accepted, verify };
}

async function verifyTimingRuns({ pages, limit, ...source }) {
  const { eligible, accepted, verify } = timingVerifier(source);
  const recentSchedules = async (direct) =>
    limit > 1 && direct.length >= limit
      ? (await listRuns(source, "event=schedule", RECENT_SCHEDULES))
          .filter((run) => run?.event === "schedule")
          .map(normalizeWorkflowRun)
      : [];
  const candidates = [];
  const successful = new Map();
  const acceptListed = async (artifacts) => {
    for (const artifact of artifacts) {
      const id = artifact.workflow_run.id;
      if (!accepted.has(id)) await verify(successful.get(id), artifact);
    }
  };
  let searched = false;
  for await (const page of pages) {
    const direct = page.slice(
      0,
      Math.max(0, MAX_CANDIDATES - candidates.length),
    );
    const scheduled =
      candidates.length === 0 ? await recentSchedules(direct) : [];
    candidates.push(...page);
    const scheduledRun = (artifact) =>
      scheduled.find((entry) => eligible(entry, artifact));
    const pending = new Map();
    for (const artifact of direct.slice(0, limit)) {
      const run = scheduledRun(artifact);
      if (!run || pending.has(run.id)) break;
      pending.set(run.id, verify(run, artifact));
    }
    await Promise.all(pending.values());
    for (const artifact of direct.slice(pending.size)) {
      if (accepted.size === limit) break;
      if (accepted.has(artifact.workflow_run.id)) continue;
      let run;
      try {
        run =
          scheduledRun(artifact) ??
          normalizeWorkflowRun(
            await source.api(
              `repos/${source.repository}/actions/runs/${artifact.workflow_run.id}`,
            ),
          );
      } catch {
        continue;
      }
      await verify(run, artifact);
    }
    if (accepted.size === limit) break;
    if (candidates.length <= MAX_CANDIDATES) continue;
    if (searched) {
      await acceptListed(page);
    } else {
      searched = true;
      for (let index = 1; index <= MAX_SUCCESSFUL_RUN_PAGES; index += 1) {
        const runs = await listRuns(
          source,
          "status=success",
          SUCCESSFUL_RUN_PAGE_SIZE,
          index,
        );
        for (const run of runs.filter((item) => isGitHubId(item?.id)))
          successful.set(run.id, normalizeWorkflowRun(run));
        await acceptListed(candidates);
        if (accepted.size >= limit || runs.length < SUCCESSFUL_RUN_PAGE_SIZE)
          break;
      }
    }
    if (accepted.size >= limit) break;
  }
  candidates.sort(newestArtifactFirst);
  const orderedIds = new Set(
    candidates
      .map((artifact) => artifact.workflow_run.id)
      .filter((id) => accepted.has(id)),
  );
  return [...orderedIds].slice(0, limit).map(String);
}

function write({ runIds, artifactName }) {
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `run-ids=${JSON.stringify(runIds)}\nartifact-name=${artifactName}\n`,
    );
  console.log(JSON.stringify({ run_ids: runIds, artifact_name: artifactName }));
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  let selection = EMPTY_SELECTION;
  try {
    selection = await findTimingRuns({
      repository: process.env.CI_REPOSITORY,
      branch: process.env.CI_DEFAULT_BRANCH,
      repositoryId: process.env.CI_REPOSITORY_ID,
      tier: process.env.CI_TIMING_TIER,
      testMode: process.env.CI_TEST_MODE,
    });
  } catch {
    // History improves shard ordering but must never block CI.
  }
  write(selection);
}
