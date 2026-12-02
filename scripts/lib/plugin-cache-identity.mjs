import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

import { npmInvocation } from "./npm-invocation.mjs";

// Bump when install inputs or cache publication rules change.
export const INSTALL_CACHE_FORMAT = "2";

/** @param {string} value */
const identityDigest = (value) =>
  createHash("sha256").update(value).digest("hex").slice(0, 24);

/** @param {string} hostname */
export const hostCacheIdentity = (hostname) => {
  const name = hostname.trim().toLowerCase();
  if (name === "") throw new Error("the local hostname is unavailable");
  return /^(?!\.{1,2}$)[a-z0-9._-]{1,48}$/u.test(name)
    ? name
    : `~${identityDigest(name)}`;
};

/** Query names that may carry registry credentials rather than routing. */
const REGISTRY_CREDENTIAL_QUERY = new Set([
  "token",
  "auth",
  "password",
  "_auth",
  "_authtoken",
  "access_token",
  "api_key",
  "apikey",
  "secret",
]);

/** @param {string} registry */
export const registryCacheIdentity = (registry) => {
  const url = URL.parse(registry);
  if (url === null || !["https:", "http:"].includes(url.protocol))
    throw new Error("npm registry must be an HTTP or HTTPS URL");
  // Origin excludes userinfo. Only the digest reaches disk, even when the URL
  // path contains private information. Keep non-credential query routing, and
  // fold credential query values in through a one-way digest so private
  // registry views selected by token/auth do not share a ready-cache identity
  // while raw credential bytes never appear in the on-disk key.
  const kept = new URLSearchParams();
  /** @type {string[]} */
  const credentialPairs = [];
  for (const [name, value] of url.searchParams) {
    if (REGISTRY_CREDENTIAL_QUERY.has(name.toLowerCase()))
      credentialPairs.push(`${name.toLowerCase()}=${value}`);
    else kept.append(name, value);
  }
  const search = kept.toString();
  const query = search === "" ? "" : `?${search}`;
  const credentials =
    credentialPairs.length === 0
      ? ""
      : `|cred:${identityDigest(credentialPairs.join("&"))}`;
  return `reg${identityDigest(`${url.origin}${url.pathname}${query}${credentials}`)}`;
};

const REGISTRY_LOOKUP_TIMEOUT_MS = 5_000;
const REGISTRY_LOOKUP_MAX_BYTES = 64 * 1024;

/** @param {NodeJS.ProcessEnv} environment @param {string} cwd */
export function npmRegistryPolicy(environment, cwd) {
  const npmEnvironment = { ...environment };
  let registry;
  for (const [name, value] of Object.entries(environment)) {
    if (name.toLowerCase() !== "npm_config_registry") continue;
    if (value !== undefined && value.trim() !== "") registry = value.trim();
    delete npmEnvironment[name];
  }
  if (registry === undefined) {
    try {
      const { command, arguments: arguments_ } = npmInvocation(
        ["config", "get", "registry", "--global=false", "--loglevel=silent"],
        npmEnvironment,
      );
      const result = spawnSync(command, arguments_, {
        cwd,
        env: npmEnvironment,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: REGISTRY_LOOKUP_TIMEOUT_MS,
        maxBuffer: REGISTRY_LOOKUP_MAX_BYTES,
        windowsHide: true,
      });
      if (result.error || result.status !== 0)
        throw new Error("npm registry lookup failed");
      registry = result.stdout.trim();
    } catch {
      // npm diagnostics can contain registry configuration or credentials.
      throw new Error(
        "could not read npm's registry; check npm and its configuration",
      );
    }
  }
  const identity = registryCacheIdentity(registry);
  // Keep the resolved value fixed between cache admission and installation.
  npmEnvironment.npm_config_registry = registry;
  return { identity, environment: npmEnvironment };
}
