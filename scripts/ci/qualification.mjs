import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isGitHubId, isRecent, normalizeWorkflowRun } from "./workflow-run.mjs";
import {
  isGhRateLimitError,
  parseGitHubTimestamp,
  sameGitHubRepository,
} from "./github-api.mjs";

const ARTIFACT_NAME = "ci-full-qualification-v1";
const FAST_ARTIFACT_NAME = "ci-fast-sweep-v1";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ARTIFACT_PAGE_SIZE = 100;
const commitSha = (value) =>
  typeof value === "string" && /^[0-9a-f]{40}$/.test(value);

export function recordQualification(directory, tier = "full") {
  if (tier !== "full" && tier !== "fast")
    throw new Error(`Unsupported qualification receipt tier: ${tier}`);
  const artifactName = tier === "fast" ? FAST_ARTIFACT_NAME : ARTIFACT_NAME;
  const sourceSha = process.env.GITHUB_SHA;
  const runId = process.env.GITHUB_RUN_ID;
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT;
  const repository = process.env.GITHUB_REPOSITORY;
  if (
    !commitSha(sourceSha) ||
    !isGitHubId(runId) ||
    !isGitHubId(runAttempt) ||
    !repository
  )
    throw new Error(
      "Full qualification receipt requires source and workflow identity",
    );
  const checkoutSha = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  if (checkoutSha !== sourceSha)
    throw new Error("Qualification checkout differs from workflow source");
  mkdirSync(directory, { recursive: true });
  const path = resolve(directory, "receipt.json");
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        tier,
        sourceSha,
        repository,
        runId: Number(runId),
        runAttempt: Number(runAttempt),
        qualifiedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `receipt_name=${artifactName}\nreceipt_path=${path}\n`,
    );
}

function* listQualificationArtifacts(api, repository, artifactName) {
  let seen = 0;
  for (let page = 1; ; page += 1) {
    const listing = api(
      `repos/${repository}/actions/artifacts`,
      "-f",
      `name=${artifactName}`,
      "-F",
      `per_page=${ARTIFACT_PAGE_SIZE}`,
      "-F",
      `page=${page}`,
    );
    if (!Array.isArray(listing?.artifacts))
      throw new Error("Missing qualification artifact inventory");
    yield* listing.artifacts;
    seen += listing.artifacts.length;
    if (
      listing.artifacts.length < ARTIFACT_PAGE_SIZE ||
      (Number.isSafeInteger(listing.total_count) && seen >= listing.total_count)
    )
      return;
  }
}

function admit() {
  if (process.env.CI_FORCE_FULL === "true")
    return {
      run_full: true,
      reason: "Forced daily runner and dependency refresh",
    };
  const repository = process.env.CI_REPOSITORY;
  const rawRepositoryId = process.env.CI_REPOSITORY_ID;
  const branch = process.env.CI_DEFAULT_BRANCH;
  const head = process.env.HEAD_SHA;
  if (
    !repository ||
    !isGitHubId(process.env.GITHUB_RUN_ID) ||
    !isGitHubId(rawRepositoryId) ||
    !branch ||
    !commitSha(head)
  )
    return {
      run_full: true,
      reason: "Qualification lookup identity is incomplete",
    };

  const repositoryId = Number(rawRepositoryId);
  const now = Date.now();
  const deadline = now + 20_000;
  const api = (...arguments_) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      throw new Error("Qualification lookup budget exhausted");
    return JSON.parse(
      execFileSync("gh", ["api", "--method", "GET", ...arguments_], {
        encoding: "utf8",
        timeout: Math.min(15_000, remaining),
        maxBuffer: 8 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  };
  const qualificationTier =
    process.env.CI_QUALIFICATION_TIER === "fast" ? "fast" : "full";
  const acceptedArtifactNames =
    qualificationTier === "fast"
      ? [ARTIFACT_NAME, FAST_ARTIFACT_NAME]
      : [ARTIFACT_NAME];
  try {
    for (const artifactName of acceptedArtifactNames) {
      const seenArtifacts = new Set();
      const candidates = listQualificationArtifacts(
        api,
        repository,
        artifactName,
      )
        .filter((artifact) => {
          const lineage = artifact?.workflow_run;
          const recent = isRecent(artifact?.created_at, now, MAX_AGE_MS);
          return (
            artifact?.name === artifactName &&
            artifact?.expired === false &&
            recent &&
            isGitHubId(lineage?.id) &&
            String(lineage.id) !== process.env.GITHUB_RUN_ID &&
            lineage?.repository_id === repositoryId &&
            lineage?.head_repository_id === repositoryId &&
            lineage?.head_branch === branch &&
            lineage?.head_sha === head
          );
        })
        .filter(({ id, workflow_run: lineage }) => {
          if (!isGitHubId(id)) return true;
          const key = `${String(lineage.id)}:${String(id)}`;
          if (seenArtifacts.has(key)) return false;
          seenArtifacts.add(key);
          return true;
        })
        .take(3);
      for (const artifact of candidates) {
        let run;
        try {
          run = normalizeWorkflowRun(
            api(`repos/${repository}/actions/runs/${artifact.workflow_run.id}`),
          );
        } catch (cause) {
          if (isGhRateLimitError(cause)) throw cause;
          continue;
        }
        // A rerun keeps the run ID, so an older attempt may have left a receipt.
        const uploaded = parseGitHubTimestamp(artifact.created_at);
        const attempt = run.run_attempt;
        if (
          !isGitHubId(attempt) ||
          !(uploaded >= parseGitHubTimestamp(run.created_at)) ||
          ((Number(attempt) > 1 || run.run_started_at !== undefined) &&
            !(uploaded >= parseGitHubTimestamp(run.run_started_at)))
        )
          continue;
        // An old run can upload a new artifact when only its gate is rerun.
        // Bound the original run age as well so retries cannot renew stale proof.
        if (
          isRecent(run.created_at, Date.now(), MAX_AGE_MS) &&
          run.id === artifact.workflow_run.id &&
          run.status === "completed" &&
          run.conclusion === "success" &&
          run.workflowPath?.file === ".github/workflows/ci.yml" &&
          ["schedule", "workflow_dispatch"].includes(run.event) &&
          run.head_sha === head &&
          run.head_branch === branch &&
          (run.repository === undefined ||
            (run.repository?.id === repositoryId &&
              sameGitHubRepository(run.repository?.full_name, repository))) &&
          (run.head_repository?.id === undefined ||
            run.head_repository.id === repositoryId) &&
          sameGitHubRepository(run.head_repository?.full_name, repository)
        ) {
          return {
            run_full: false,
            run_id: run.id,
            reason: `Reusing ${artifactName === FAST_ARTIFACT_NAME ? "fast main sweep" : "full qualification"} from run ${run.id}; no fresh provider observation`,
          };
        }
      }
    }
    return {
      run_full: true,
      reason: `No trusted ${qualificationTier === "fast" ? "main verification" : "full qualification"} for this SHA within 24 hours`,
    };
  } catch {
    return {
      run_full: true,
      reason: "Qualification lookup unavailable; running full validation",
    };
  }
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const decision = admit();
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries(decision)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
    );
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Scheduled qualification\n\n${decision.reason}.\n`,
    );
  console.log(JSON.stringify(decision));
}
