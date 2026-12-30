import type { Stats } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { permitsCacheDirectory } from "../filesystem/cacheWriteScope.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { execFileOutput } from "./ExecFileOutput.js";

const STICKY = 0o1000;
const ACL_LISTING_TIMEOUT_MS = 15_000;

export const privatelyOwned = (stats: Stats, uid: number): boolean =>
  stats.uid === uid && (stats.mode & 0o022) === 0;

const ancestorsTrusted = async (
  path: string,
  uid: number,
): Promise<boolean> => {
  for (let current = path; ; current = dirname(current)) {
    const stats = await lstat(current);
    if (!stats.isDirectory() || (stats.uid !== uid && stats.uid !== 0))
      return false;
    if (
      (stats.mode & 0o022) !== 0 &&
      !(stats.uid === 0 && (stats.mode & STICKY) !== 0)
    )
      return false;
    if (dirname(current) === current) return true;
  }
};

export const realAncestors = (path: string): string[] => {
  const paths = [path];
  for (let current = path; dirname(current) !== current;) {
    current = dirname(current);
    paths.push(current);
  }
  return paths;
};

const ACL_WRITE_RIGHTS: ReadonlySet<string> = new Set([
  "write",
  "append",
  "writeattr",
  "writeextattr",
  "writesecurity",
  "chown",
  "delete",
  "add_file",
  "add_subdirectory",
  "delete_child",
]);

export const aclListingGrantsWrite = (listing: string): boolean =>
  listing.split("\n").some((line) => {
    const entry =
      /^\s*\d+:\s+\S+\s+(?:inherited\s+)?(allow|deny)\s+(\S+)/u.exec(line);
    return (
      entry?.[1] === "allow" &&
      (entry[2] ?? "").split(",").some((right) => ACL_WRITE_RIGHTS.has(right))
    );
  });

export const withoutAclWriteGrants = async (
  paths: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv>,
  signal: AbortSignal | undefined,
): Promise<boolean> => {
  if (HOST_PLATFORM.platform !== "darwin") return true;
  const { stdout } = await execFileOutput("/bin/ls", ["-lde", "--", ...paths], {
    env: environment,
    timeout: ACL_LISTING_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    stopSignal: "SIGTERM",
    ...(signal === undefined ? {} : { signal }),
  });
  return !aclListingGrantsWrite(stdout);
};

export const trustedCacheDirectory = async (
  directory: string,
  uid: number,
): Promise<string | undefined> => {
  if (!(await permitsCacheDirectory(directory))) return undefined;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const named = await lstat(directory);
  if (!named.isDirectory() || !privatelyOwned(named, uid)) return undefined;
  const root = await realpath(directory);
  return (await ancestorsTrusted(root, uid)) ? root : undefined;
};
