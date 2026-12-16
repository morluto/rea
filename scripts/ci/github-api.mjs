import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const RATE_LIMIT_MESSAGE =
  /(?:API rate limit exceeded|exceeded a secondary rate limit)/iu;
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

function readGhResponse(output) {
  if (typeof output !== "string") return undefined;
  const separator = /\r?\n\r?\n/u.exec(output);
  if (!separator) return undefined;
  const [statusLine, ...lines] = output
    .slice(0, separator.index)
    .split(/\r?\n/u);
  const status = /^HTTP\/\S+ (\d{3})(?: |$)/u.exec(statusLine)?.[1];
  if (status === undefined) return undefined;
  const headers = new Map();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    headers.set(
      line.slice(0, colon).toLowerCase(),
      line.slice(colon + 1).trim(),
    );
  }
  return {
    status: Number(status),
    headers,
    body: output.slice(separator.index + separator[0].length),
  };
}

function hasRateLimitMessage(body) {
  try {
    const message = JSON.parse(body)?.message;
    return typeof message === "string" && RATE_LIMIT_MESSAGE.test(message);
  } catch {
    return false;
  }
}

/** The paginated CLI leaves stdout available for retained job page JSON. */
export function isGhRateLimitError(cause) {
  const stderr = cause?.stderr;
  if (typeof stderr !== "string") return false;
  const match = /^gh: ([^\r\n]*) \(HTTP (403|429)\)\r?$/mu.exec(stderr);
  return (
    match?.[2] === "429" ||
    (match?.[2] === "403" && RATE_LIMIT_MESSAGE.test(match[1]))
  );
}

function cooldownUntil(response, now) {
  if (!response || ![403, 429].includes(response.status)) return undefined;
  const { headers, body, status } = response;
  const exhausted = headers.get("x-ratelimit-remaining") === "0";
  const retryAfter = headers.get("retry-after");
  if (
    status === 403 &&
    !exhausted &&
    retryAfter === undefined &&
    !hasRateLimitMessage(body)
  )
    return undefined;
  const milliseconds = (value) => {
    if (!/^\d+$/u.test(value ?? "")) return undefined;
    const ms = Number(value) * 1_000;
    return Number.isSafeInteger(ms) ? ms : undefined;
  };
  const reset = exhausted
    ? milliseconds(headers.get("x-ratelimit-reset"))
    : undefined;
  const retryMs = milliseconds(retryAfter);
  if (retryMs !== undefined) return Math.max(reset ?? 0, now + retryMs);
  return reset !== undefined && reset > now ? reset : now + 60_000;
}

export function createGhApiRequest({ env = process.env, now = Date.now } = {}) {
  let blockedUntil = -Infinity;
  return async (method, endpoint, budget) => {
    if (method !== "GET")
      throw new Error(
        "GitHub API transport supports read-only GET requests only",
      );
    const started = now();
    const remaining = budget.limitMs - (started - budget.startedAt);
    if (remaining <= 0) throw new Error("lookup_time_budget_exhausted");
    if (started < blockedUntil) throw new Error("github_api_rate_limited");
    let stdout;
    try {
      ({ stdout } = await execFileAsync(
        "gh",
        ["api", "--method", "GET", "--include", endpoint],
        {
          env,
          encoding: "utf8",
          maxBuffer: MAX_BUFFER,
          timeout: Math.min(REQUEST_TIMEOUT_MS, remaining),
        },
      ));
    } catch (cause) {
      const until = cooldownUntil(readGhResponse(cause?.stdout), now());
      if (until === undefined) throw cause;
      blockedUntil = Math.max(blockedUntil, until);
      throw new Error("github_api_rate_limited", { cause });
    }
    try {
      return JSON.parse(readGhResponse(stdout)?.body ?? "");
    } catch (cause) {
      throw new Error("github_api_malformed_json", { cause });
    }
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
