import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

export function validateRepository(repository) {
  if (typeof repository !== "string" || !REPOSITORY_NAME.test(repository))
    throw new Error(
      "CI_REPOSITORY must be an owner/name repository identifier",
    );
  return repository;
}

export function sameGitHubRepository(left, right) {
  return (
    typeof left === "string" &&
    typeof right === "string" &&
    REPOSITORY_NAME.test(left) &&
    left.toLowerCase() === right.toLowerCase()
  );
}

async function requestGhJson(args, budget, env, now) {
  const remaining = budget.limitMs - (now() - budget.startedAt);
  if (remaining <= 0) throw new Error("lookup_time_budget_exhausted");
  const { stdout } = await execFileAsync("gh", ["api", ...args], {
    env,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    timeout: Math.min(REQUEST_TIMEOUT_MS, remaining),
  });
  try {
    return JSON.parse(stdout);
  } catch (cause) {
    throw new Error("github_api_malformed_json", { cause });
  }
}

export function createGhApiRequest({ env = process.env, now = Date.now } = {}) {
  return async (method, endpoint, budget) => {
    if (method !== "GET")
      throw new Error(
        "GitHub API transport supports read-only GET requests only",
      );
    return await requestGhJson(["--method", "GET", endpoint], budget, env, now);
  };
}

export function createGhPullRequestHeadLookup({
  env = process.env,
  now = Date.now,
} = {}) {
  return async (repository, refs, budget) => {
    const [owner, name] = validateRepository(repository).split("/");
    const variables = refs.map((_, index) => `$head${index}:String!`);
    const fields = refs.map(
      (_, index) => `
        head${index}: pullRequests(headRefName: $head${index}, states: [OPEN], first: 12) {
          totalCount
          pageInfo { hasNextPage }
          nodes { number state isDraft headRefName headRefOid headRepository { databaseId } baseRefName }
        }`,
    );
    const query = `query($owner:String!, $name:String!, ${variables.join(", ")}) {
      repository(owner: $owner, name: $name) {
        databaseId
        ${fields.join("\n")}
      }
    }`;
    const args = [
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      ...refs.flatMap((ref, index) => ["-f", `head${index}=${ref}`]),
    ];
    return await requestGhJson(args, budget, env, now);
  };
}

const GITHUB_TIMESTAMP =
  /^(?<date>\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;

export function parseGitHubTimestamp(value) {
  if (typeof value !== "string") return NaN;
  const date = GITHUB_TIMESTAMP.exec(value)?.groups?.date;
  if (date === undefined) return NaN;
  const midnight = new Date(`${date}T00:00:00Z`);
  if (
    !Number.isFinite(midnight.getTime()) ||
    midnight.toISOString().slice(0, 10) !== date
  )
    return NaN;
  return Date.parse(value);
}
