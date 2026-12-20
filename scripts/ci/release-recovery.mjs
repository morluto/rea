import { execFile } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { valid } from "semver";
import { z } from "zod";

import { isGitHubId } from "./workflow-run.mjs";
import { validateVerifiedPackage } from "./verified-package.mjs";
import { verifyPublishedPackageIntegrity } from "./qualified-package-envelope.mjs";
import { readMergedReleasePullRequest } from "../lib/release-pull-request.mjs";
import { githubApi, requireCurrentMainCheckpoint } from "./release-attempt.mjs";

const execute = promisify(execFile);
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const positive = z
  .union([z.string(), z.number()])
  .refine(isGitHubId)
  .transform(Number);
const versionSchema = z
  .string()
  .refine(
    (value) => valid(value) === value && !value.includes("+"),
    "Expected an exact release version without build metadata",
  );
const repositorySchema = z.string().regex(/^[\w.-]+\/[\w.-]+$/u);

export function selectRecoveryRelease({
  runId,
  repository,
  version,
  run,
  jobs,
  release,
  tagSha,
}) {
  repositorySchema.parse(repository);
  versionSchema.parse(version);
  const original = z
    .object({
      id: z.literal(z.number().int().positive().parse(runId)),
      run_attempt: positive,
      referenced_workflows: z
        .array(z.object({ path: z.string(), sha }))
        .default([]),
      path: z.literal(".github/workflows/release.yml"),
      event: z.literal("pull_request"),
      status: z.literal("completed"),
      repository: z.object({ full_name: z.literal(repository) }),
      head_repository: z.object({ full_name: z.literal(repository) }),
    })
    .parse(run);
  if (tagSha !== undefined) {
    sha.parse(tagSha);
    z.object({
      tag_name: z.literal(`rea-agents-${version}`),
      draft: z.literal(false),
      published_at: z.string().min(1),
    }).parse(release);
  } else if (release !== undefined) {
    throw new Error("Expected consistent GitHub release identity");
  }
  const allJobs = z
    .array(
      z.object({
        name: z.string(),
        run_id: z.literal(original.id),
        status: z.string(),
        run_attempt: positive.optional(),
        conclusion: z.string().nullable(),
        steps: z
          .array(
            z.object({ name: z.string(), conclusion: z.string().nullable() }),
          )
          .default([]),
      }),
    )
    .parse(jobs);
  const runAttempt = original.run_attempt;
  const newestAttempt = new Map();
  for (const job of allJobs) {
    if (runAttempt > 1 && job.run_attempt === undefined)
      throw new Error("Missing job attempt for rerun");
    const attempt = job.run_attempt ?? runAttempt;
    if (attempt > runAttempt)
      throw new Error("Original job belongs to a future attempt");
    newestAttempt.set(
      job.name,
      Math.max(newestAttempt.get(job.name) ?? 0, attempt),
    );
  }
  const parsedJobs = allJobs.filter(
    (job) => (job.run_attempt ?? runAttempt) === newestAttempt.get(job.name),
  );
  const requireJob = (...names) => {
    const matches = parsedJobs.filter((job) => names.includes(job.name));
    if (matches.length !== 1 || matches[0].status !== "completed")
      throw new Error(
        `Expected one completed original job: ${names.join(" or ")}`,
      );
    return matches[0];
  };
  const hasAuthorization = parsedJobs.some(
    ({ name }) => name === "Authorize qualified npm publication",
  );
  let source = tagSha;
  if (hasAuthorization || source === undefined) {
    const qualification = original.referenced_workflows.filter(
      ({ path, sha: revision }) =>
        path === `${repository}/.github/workflows/ci.yml@${revision}`,
    );
    if (qualification.length !== 1)
      throw new Error(
        "Expected one source revision from the original CI workflow reference",
      );
    if (source !== undefined && source !== qualification[0].sha)
      throw new Error(
        "The release tag differs from the original qualified source",
      );
    source = qualification[0].sha;
  }
  const gate =
    hasAuthorization || tagSha === undefined
      ? requireJob("Authorize qualified npm publication")
      : requireJob(
          "Create qualified GitHub release",
          "Release reviewed main merge",
        );
  const qualification = requireJob(
    "Qualify exact release revision / CI required",
  );
  for (const job of [gate, qualification])
    if (job.conclusion !== "success")
      throw new Error(`Original release did not pass ${job.name}`);
  const publish = requireJob("Publish to npm");
  if (hasAuthorization) {
    const authorizedAt = gate.run_attempt ?? runAttempt;
    if ((qualification.run_attempt ?? runAttempt) > authorizedAt)
      throw new Error("Release qualification postdates npm authorization");
    if (authorizedAt > (publish.run_attempt ?? runAttempt))
      throw new Error("npm authorization postdates the publication attempt");
  }
  const writes = publish.steps.filter((step) => step.name === "Publish");
  const verificationJobs = parsedJobs.filter(
    (job) => job.name === "Verify published npm package",
  );
  if (
    verificationJobs.length > 1 ||
    verificationJobs.some((job) => job.status !== "completed")
  )
    throw new Error(
      "Expected at most one completed original npm verification job",
    );
  const verified = [publish, ...verificationJobs]
    .filter(
      (job) =>
        (job.run_attempt ?? runAttempt) >= (publish.run_attempt ?? runAttempt),
    )
    .flatMap((job) => job.steps)
    .filter((step) => step.name === "Verify published npm bytes and dist-tag");
  if (!(
    (writes.length === 1 && writes[0].conclusion === "success") ||
    (verified.length === 1 && verified[0].conclusion === "success")
  ))
    throw new Error(
      "Original npm publication did not succeed or verify existing bytes",
    );
  return {
    version,
    source_sha: source,
    run_id: original.id,
    run_attempt: original.run_attempt,
  };
}

export function parseRecoveryJobs(input) {
  const pages = z
    .array(
      z.object({
        total_count: z.number().int().nonnegative(),
        jobs: z.array(z.looseObject({ id: z.number().int().positive() })),
      }),
    )
    .min(1)
    .parse(input);
  const jobs = pages.flatMap((page) => page.jobs);
  if (
    pages.some((page) => page.total_count !== jobs.length) ||
    new Set(jobs.map((job) => job.id)).size !== jobs.length
  )
    throw new Error("Incomplete or overlapping recovery job pages");
  return jobs;
}

/** Bind existing npm bytes to the original qualified archive, without rebuilding it. */
export async function verifyRecoveryPackage({
  directory,
  sourceSha,
  runId,
  runAttempt,
  version,
  integrity,
}) {
  const tarball = await validateVerifiedPackage({
    directory,
    sourceSha,
    runId,
    runAttempt,
    packageVersion: version,
    nodeVersion: process.version,
    allowLegacyManifest: true,
  });
  await verifyPublishedPackageIntegrity(tarball, integrity);
  return { version, sourceSha, runId, runAttempt, integrity };
}

async function command(program, args, cwd) {
  return (
    await execute(program, args, { cwd, maxBuffer: 16 * 1024 * 1024 })
  ).stdout.trim();
}

async function main() {
  const [operation, ...extra] = process.argv.slice(2);
  if (extra.length || !["resolve", "verify"].includes(operation))
    throw new Error(
      "Usage: node scripts/ci/release-recovery.mjs resolve|verify",
    );
  const version = versionSchema.parse(process.env.RECOVERY_VERSION);
  const runId = positive.parse(process.env.RECOVERY_RUN_ID);
  if (operation === "resolve") {
    if (process.env.GITHUB_REF !== "refs/heads/main")
      throw new Error("Run release recovery from main");
    const repository = repositorySchema.parse(process.env.GITHUB_REPOSITORY);
    const api = async (path) =>
      JSON.parse(await command("gh", ["api", `repos/${repository}/${path}`]));
    const run = await api(`actions/runs/${runId}`);
    const jobs = parseRecoveryJobs(
      JSON.parse(
        await command("gh", [
          "api",
          "--paginate",
          "--slurp",
          `repos/${repository}/actions/runs/${runId}/jobs?filter=all&per_page=100`,
        ]),
      ),
    );
    const tagSha = await command("git", [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/tags/rea-agents-${version}^{commit}`,
    ]).catch((error) => {
      if (error.code !== 1) throw error;
      return undefined;
    });
    const github = githubApi(repository, process.env.GH_TOKEN);
    const releaseResponse = await github(`releases/tags/rea-agents-${version}`);
    if (releaseResponse.status !== 404 && !releaseResponse.ok)
      throw new Error(
        `GitHub release lookup failed: HTTP ${releaseResponse.status}`,
      );
    const release = releaseResponse.ok
      ? await releaseResponse.json()
      : undefined;
    const selection = selectRecoveryRelease({
      runId,
      repository,
      version,
      run,
      jobs,
      release,
      tagSha: release === undefined ? undefined : tagSha,
    });
    if (tagSha !== undefined && tagSha !== selection.source_sha)
      throw new Error("The existing tag differs from the recovered source");
    let pr;
    if (release === undefined) {
      const source = selection.source_sha;
      pr = await readMergedReleasePullRequest(command, {
        repository,
        source,
        targetBranch: "main",
      });
      if (!pr)
        throw new Error(
          "The recovered candidate is not a merged main release PR",
        );
      await requireCurrentMainCheckpoint(command, github, source);
    }
    await appendFile(
      z.string().min(1).parse(process.env.GITHUB_OUTPUT),
      Object.entries({
        ...selection,
        github_published: release !== undefined,
        release_pr: pr?.number ?? "",
      })
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
    );
    process.stdout.write(`${JSON.stringify(selection)}\n`);
    return;
  }
  const sourceDirectory = z
    .string()
    .min(1)
    .parse(process.env.RECOVERY_SOURCE_DIRECTORY);
  const sourceSha = sha.parse(process.env.RECOVERY_SOURCE_SHA);
  if (
    (await command("git", ["rev-parse", "HEAD"], sourceDirectory)) !== sourceSha
  )
    throw new Error("Recovery checkout differs from the released source");
  z.object({ version: z.literal(version) }).parse(
    JSON.parse(await readFile(join(sourceDirectory, "package.json"), "utf8")),
  );
  const integrity = z
    .string()
    .parse(
      JSON.parse(
        await command("npm", [
          "view",
          `rea-agents@${version}`,
          "dist.integrity",
          "--json",
          "--registry=https://registry.npmjs.org",
        ]),
      ),
    );
  const result = await verifyRecoveryPackage({
    directory: z.string().min(1).parse(process.env.RECOVERY_ARTIFACT_DIRECTORY),
    sourceSha,
    runId,
    runAttempt: positive.parse(process.env.RECOVERY_RUN_ATTEMPT),
    version,
    integrity,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
