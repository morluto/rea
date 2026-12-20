import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { validateRepository, parseGitHubTimestamp } from "./github-api.mjs";

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_PAGES = 10;
const PAGE_SIZE = 100;

const RETAINED_CACHE_GENERATIONS = 2;

const PREFIX_PATTERNS = [
  /^rea-static-v1-[A-Za-z0-9]+-[A-Za-z0-9]+-$/u,
  /^rea-static-deep-v1-[A-Za-z0-9]+-[A-Za-z0-9]+-$/u,
  /^rea-portable-build-v2-[A-Za-z0-9]+-[A-Za-z0-9]+-$/u,
  /^rea-windows-build-v1-[A-Za-z0-9]+-[A-Za-z0-9]+-$/u,
  /^knip-meta-v1-[A-Za-z0-9]+-$/u,
  /^knip-meta-v2-[A-Za-z0-9]+-[A-Za-z0-9]+-$/u,
];

/** Validate one family's selection scope before examining cache entries. */
function validateRetentionFamily({ prefix, keepKey }, keepGenerations) {
  if (
    typeof prefix !== "string" ||
    !PREFIX_PATTERNS.some((pattern) => pattern.test(prefix))
  )
    throw new Error(
      "Cache retention prefix must be one Turbo family or versioned Knip metadata family for one OS and architecture, or one legacy Knip family for one OS",
    );
  if (!Number.isSafeInteger(keepGenerations) || keepGenerations < 1)
    throw new Error("Cache retention must keep at least one generation");
  if (
    keepKey !== undefined &&
    (typeof keepKey !== "string" ||
      !keepKey.startsWith(prefix) ||
      keepKey === prefix)
  )
    throw new Error("Cache retention keep key must extend its prefix");
  return { prefix, keepKey, keepGenerations };
}

function normalizeCache(cache, index) {
  if (typeof cache !== "object" || cache === null || Array.isArray(cache))
    throw new Error(`Cache entry ${String(index + 1)} is malformed`);
  const { id, key, size_in_bytes: size } = cache;
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new Error(`Cache entry ${String(index + 1)} has an invalid id`);
  if (typeof key !== "string" || key.length === 0 || /[\r\n]/u.test(key))
    throw new Error(`Cache entry ${String(index + 1)} has an invalid key`);
  const createdAt = parseGitHubTimestamp(cache.created_at);
  const accessedAt = parseGitHubTimestamp(
    cache.last_accessed_at ?? cache.created_at,
  );
  if (!Number.isFinite(createdAt) || !Number.isFinite(accessedAt))
    throw new Error(
      `Cache entry ${String(index + 1)} has an invalid timestamp`,
    );
  if (!Number.isSafeInteger(size) || size < 0)
    throw new Error(`Cache entry ${String(index + 1)} has an invalid size`);
  const version = cache.version;
  if (typeof version !== "string" || !/^[a-f0-9]{64}$/u.test(version))
    throw new Error(`Cache entry ${String(index + 1)} has an invalid version`);
  const ref = cache.ref;
  if (typeof ref !== "string" || !/^refs\/[^\s]+$/u.test(ref))
    throw new Error(`Cache entry ${String(index + 1)} has an invalid ref`);
  return { id, key, version, ref, createdAt, accessedAt, size };
}

function sameStableIdentity(left, right) {
  return (
    left.key === right.key &&
    left.version === right.version &&
    left.ref === right.ref &&
    left.size === right.size &&
    left.createdAt === right.createdAt
  );
}

function uniqueById(entries) {
  const byId = new Map();
  for (const entry of entries) {
    const existing = byId.get(entry.id);
    if (existing === undefined) {
      byId.set(entry.id, entry);
      continue;
    }
    if (!sameStableIdentity(existing, entry))
      throw new Error(
        `Cache id ${String(entry.id)} was listed with inconsistent fields`,
      );
    if (entry.accessedAt > existing.accessedAt) byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

function byNewest(left, right) {
  if (left.createdAt !== right.createdAt)
    return right.createdAt - left.createdAt;
  return right.id - left.id;
}

export function selectPrefixDeletions(
  caches,
  family = {},
  keepGenerations = RETAINED_CACHE_GENERATIONS,
) {
  return selectFamilyDeletions(
    caches,
    validateRetentionFamily(family, keepGenerations),
  );
}

function selectFamilyDeletions(caches, { prefix, keepKey, keepGenerations }) {
  const entries = uniqueById(caches.map(normalizeCache));
  for (const entry of entries)
    if (!entry.key.startsWith(prefix))
      throw new Error(
        `Refusing to evaluate a cache outside ${prefix}: ${entry.key}`,
      );
  const protectedIds = new Set();
  const restoreScopes = new Map();
  for (const entry of entries.toSorted(byNewest)) {
    const scope = `${entry.ref}\n${entry.version}`;
    const state = restoreScopes.get(scope) ?? { count: 0, keys: new Set() };
    if (state.keys.size >= keepGenerations) continue;
    if (state.count < keepGenerations || !state.keys.has(entry.key))
      protectedIds.add(entry.id);
    state.count += 1;
    state.keys.add(entry.key);
    restoreScopes.set(scope, state);
  }
  if (keepKey !== undefined)
    for (const entry of entries)
      if (entry.key === keepKey) protectedIds.add(entry.id);
  return entries.filter((entry) => !protectedIds.has(entry.id));
}

export function selectNpmDownloadDuplicateDeletions(caches) {
  const entries = uniqueById(caches.map(normalizeCache));
  for (const entry of entries)
    if (!entry.key.startsWith("npm-download-"))
      throw new Error(
        `Refusing to evaluate a non-download cache: ${entry.key}`,
      );
  const groups = new Map();
  for (const entry of entries) {
    const identity = `${entry.version}\n${entry.ref}\n${entry.key}`;
    const group = groups.get(identity) ?? [];
    group.push(entry);
    groups.set(identity, group);
  }
  const deletions = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const ranked = [...group].sort((left, right) => {
      if (left.accessedAt !== right.accessedAt)
        return right.accessedAt - left.accessedAt;
      if (left.createdAt !== right.createdAt)
        return right.createdAt - left.createdAt;
      return right.id - left.id;
    });
    deletions.push(...ranked.slice(1));
  }
  return deletions;
}

export async function listAllCaches(request, repository, prefix) {
  const caches = [];
  let expected;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = await request(
      "GET",
      `repos/${repository}/actions/caches?per_page=${String(PAGE_SIZE)}&page=${String(page)}&sort=created_at&direction=desc&key=${encodeURIComponent(prefix)}`,
    );
    if (
      typeof body !== "object" ||
      body === null ||
      Array.isArray(body) ||
      !Array.isArray(body.actions_caches)
    )
      throw new Error("GitHub cache list is malformed");
    if (body.actions_caches.length > PAGE_SIZE)
      throw new Error("GitHub cache list page exceeds the requested page size");
    const count = body.total_count;
    if (!Number.isSafeInteger(count) || count < 0)
      throw new Error("GitHub cache list has a missing or invalid total_count");
    expected ??= count;
    if (expected !== count && (count !== 0 || body.actions_caches.length > 0))
      throw new Error("GitHub cache list changed during pagination");
    caches.push(...body.actions_caches);
    if (body.actions_caches.length < PAGE_SIZE || caches.length === expected) {
      if (new Set(caches.map((cache) => cache?.id)).size !== expected)
        throw new Error("GitHub cache list is incomplete");
      return caches;
    }
  }
  throw new Error(
    `Cache list for ${prefix} exceeded ${String(MAX_PAGES)} pages; deleted nothing`,
  );
}

export async function retainCaches({
  repository,
  request,
  deleteCache,
  families = [],
  dedupeNpmDownloads = false,
  dryRun = false,
}) {
  validateRepository(repository);
  const validatedFamilies = new Map();
  for (const family of families) {
    const selection = validateRetentionFamily(
      family,
      RETAINED_CACHE_GENERATIONS,
    );
    if (validatedFamilies.has(selection.prefix))
      throw new Error(`Duplicate cache retention prefix ${selection.prefix}`);
    validatedFamilies.set(selection.prefix, selection);
  }
  const owners = new Map();
  const inventory = async (prefix) => {
    const caches = await listAllCaches(request, repository, prefix);
    for (const cache of caches) {
      const id = cache?.id;
      if (owners.has(id) && owners.get(id) !== prefix)
        throw new Error("Conflicting ID across multiple cache families");
      owners.set(id, prefix);
    }
    return caches;
  };
  const plan = [];
  for (const family of validatedFamilies.values()) {
    const caches = await inventory(family.prefix);
    plan.push({
      prefix: family.prefix,
      deletions: selectFamilyDeletions(caches, family),
    });
  }
  const npmDeletions = dedupeNpmDownloads
    ? selectNpmDownloadDuplicateDeletions(await inventory("npm-download-"))
    : [];
  if (!dryRun)
    for (const entry of [
      ...plan.flatMap((family) => family.deletions),
      ...npmDeletions,
    ])
      await deleteCache(entry.id);
  return { dryRun, plan, npmDeletions };
}

function familyWithKeepKey(env, prefixName, keepName) {
  const prefix = env[prefixName];
  const keepKey = env[keepName];
  const hasPrefix = typeof prefix === "string" && prefix.length > 0;
  const hasKeepKey = typeof keepKey === "string" && keepKey.length > 0;
  if (!hasPrefix && !hasKeepKey) return undefined;
  if (!hasPrefix || !hasKeepKey)
    throw new Error(`${keepName} is required with ${prefixName}`);
  return { prefix, keepKey };
}

function familiesFromEnv(env) {
  const families = [
    familyWithKeepKey(
      env,
      "CACHE_DEEP_ARM64_PREFIX",
      "CACHE_DEEP_ARM64_KEEP_KEY",
    ),
    familyWithKeepKey(env, "CACHE_PREFIX", "CACHE_KEEP_KEY"),
    familyWithKeepKey(env, "CACHE_DEEP_PREFIX", "CACHE_DEEP_KEEP_KEY"),
    familyWithKeepKey(env, "CACHE_KNIP_PREFIX", "CACHE_KNIP_KEEP_KEY"),
    familyWithKeepKey(
      env,
      "CACHE_KNIP_ARM64_PREFIX",
      "CACHE_KNIP_ARM64_KEEP_KEY",
    ),
    ...[
      env.CACHE_PORTABLE_PREFIX,
      env.CACHE_PORTABLE_ARM64_PREFIX,
      env.CACHE_WINDOWS_BUILD_PREFIX,
    ]
      .filter((prefix) => typeof prefix === "string" && prefix.length > 0)
      .map((prefix) => ({ prefix })),
  ].filter((family) => family !== undefined);
  if (families.length === 0 && env.DEDUPE_NPM_DOWNLOADS !== "true")
    throw new Error(
      "Cache retention requires CACHE_PREFIX or CACHE_PORTABLE_PREFIX or npm dedupe",
    );
  return families;
}

async function githubRequest(method, endpoint, env) {
  const { stdout } = await execFileAsync(
    "gh",
    ["api", "--method", method, endpoint],
    {
      env,
      encoding: "utf8",
      maxBuffer: MAX_BUFFER,
      timeout: REQUEST_TIMEOUT_MS,
    },
  );
  if (method === "DELETE") return undefined;
  try {
    return JSON.parse(stdout);
  } catch (cause) {
    throw new Error("GitHub cache API returned malformed JSON", { cause });
  }
}

async function main() {
  const env = process.env;
  if (
    env.CACHE_RETENTION_DRY_RUN !== undefined &&
    !["true", "false"].includes(env.CACHE_RETENTION_DRY_RUN)
  )
    throw new Error("CACHE_RETENTION_DRY_RUN must be true or false");
  const dryRun = env.CACHE_RETENTION_DRY_RUN === "true";
  const report = await retainCaches({
    repository: validateRepository(env.CI_REPOSITORY),
    request: (method, endpoint) => githubRequest(method, endpoint, env),
    deleteCache: async (id) => {
      try {
        await githubRequest(
          "DELETE",
          `repos/${validateRepository(env.CI_REPOSITORY)}/actions/caches/${String(id)}`,
          env,
        );
      } catch (error) {
        if (
          typeof error?.stderr === "string" &&
          /^gh: [^\r\n]*\(HTTP 404\)\r?$/mu.test(error.stderr)
        )
          return;
        throw error;
      }
    },
    families: familiesFromEnv(env),
    dedupeNpmDownloads: env.DEDUPE_NPM_DOWNLOADS === "true",
    dryRun,
  });
  const summary = {
    dryRun: report.dryRun,
    families: report.plan.map((family) => ({
      prefix: family.prefix,
      deleteCount: family.deletions.length,
      deleteBytes: family.deletions.reduce((sum, entry) => sum + entry.size, 0),
    })),
    npmDuplicateDeleteCount: report.npmDeletions.length,
    npmDuplicateDeleteBytes: report.npmDeletions.reduce(
      (sum, entry) => sum + entry.size,
      0,
    ),
  };
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) await main();
