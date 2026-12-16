import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isGitHubId, isRecent, normalizeWorkflowRun } from "./workflow-run.mjs";
import { sameGitHubRepository } from "./github-api.mjs";

const TIER_EVENTS = ["push", "schedule", "workflow_dispatch"];
const TIER_PROFILES = {
  fast: { artifactName: "test-timings-fast", events: TIER_EVENTS, limit: 1 },
  full: { artifactName: "test-timings-full", events: TIER_EVENTS, limit: 3 },
};
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CANDIDATES = 5;
const SUCCESSFUL_RUN_PAGE_SIZE = 100;
const MAX_SUCCESSFUL_RUN_PAGES = 3;
const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const EMPTY_SELECTION = { runIds: [], artifactName: "" };

function findTimingRuns({
  repository,
  branch,
  repositoryId,
  tier,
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
  // Reused and other tiers do not publish shard history. Missing history uses
  // Vitest's own assignment rather than another tier's artifact.
  if (!profile) return EMPTY_SELECTION;
  const deadline = Date.now() + 20_000;
  const api = (...arguments_) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      throw new Error("Timing history lookup budget exhausted");
    return JSON.parse(
      execFileSync("gh", ["api", "--method", "GET", ...arguments_], {
        encoding: "utf8",
        timeout: Math.min(10_000, remaining),
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  };
  const { artifactName, events, limit } = profile;
  const { artifacts } = api(
    `repos/${repository}/actions/artifacts`,
    "-f",
    `name=${artifactName}`,
    "-F",
    "per_page=100",
  );
  if (!Array.isArray(artifacts))
    throw new Error("Missing timing artifact inventory");
  const candidates = artifacts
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
    .sort(
      (left, right) =>
        Date.parse(right.created_at) - Date.parse(left.created_at),
    );

  const runIds = verifyTimingRuns({
    api,
    candidates,
    branch,
    events,
    limit,
    now,
    repository,
  });
  return runIds.length ? { runIds, artifactName } : EMPTY_SELECTION;
}

function verifyTimingRuns({
  api,
  candidates,
  branch,
  events,
  limit,
  now,
  repository,
}) {
  const accepts = (run, artifact) => {
    return (
      isRecent(run?.created_at, now, MAX_AGE_MS) &&
      run.id === artifact.workflow_run.id &&
      run.head_sha === artifact.workflow_run.head_sha &&
      run.status === "completed" &&
      run.conclusion === "success" &&
      run.workflowPath?.file === ".github/workflows/ci.yml" &&
      events.includes(run.event) &&
      run.head_branch === branch &&
      sameGitHubRepository(run.head_repository?.full_name, repository)
    );
  };
  const accepted = new Set();
  for (const artifact of candidates.slice(0, MAX_CANDIDATES)) {
    if (accepted.has(artifact.workflow_run.id)) continue;
    let run;
    try {
      run = normalizeWorkflowRun(
        api(`repos/${repository}/actions/runs/${artifact.workflow_run.id}`),
      );
    } catch {
      // A listed artifact can outlive its run or race a deletion. Its
      // lineage remains unverified, but the next candidate may still work.
      continue;
    }
    if (accepts(run, artifact)) accepted.add(run.id);
    if (accepted.size === limit) break;
  }
  if (accepted.size < limit && candidates.length > MAX_CANDIDATES) {
    // Fast successes can fill the first page while older full runs still
    // have eligible timing artifacts. Keep the lookup within the same budget.
    for (let page = 1; page <= MAX_SUCCESSFUL_RUN_PAGES; page += 1) {
      let runs;
      try {
        ({ workflow_runs: runs } = api(
          `repos/${repository}/actions/workflows/ci.yml/runs`,
          "-f",
          `branch=${branch}`,
          "-f",
          "status=success",
          "-F",
          `per_page=${SUCCESSFUL_RUN_PAGE_SIZE}`,
          "-F",
          `page=${page}`,
        ));
      } catch {
        // Keep the runs already verified if the optional search runs out of
        // time or GitHub cannot supply another page.
        break;
      }
      if (!Array.isArray(runs)) break;
      const byId = new Map(
        runs
          .filter((run) => isGitHubId(run?.id))
          .map((run) => [run.id, normalizeWorkflowRun(run)]),
      );
      for (const artifact of candidates) {
        const run = byId.get(artifact.workflow_run.id);
        if (accepts(run, artifact)) accepted.add(run.id);
      }
      if (accepted.size >= limit || runs.length < SUCCESSFUL_RUN_PAGE_SIZE)
        break;
    }
  }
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
    selection = findTimingRuns({
      repository: process.env.CI_REPOSITORY,
      branch: process.env.CI_DEFAULT_BRANCH,
      repositoryId: process.env.CI_REPOSITORY_ID,
      tier: process.env.CI_TIMING_TIER,
    });
  } catch {
    // History improves shard ordering but must never block CI.
  }
  write(selection);
}
