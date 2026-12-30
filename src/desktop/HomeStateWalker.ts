import { assertArtifactReadActive } from "../resources/index.js";
import type { BigIntStats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";

import type { DesktopPathState } from "../domain/desktop/desktopStateDiff.js";
import { isWithinAny } from "../domain/desktop/desktopStateDiff.js";
import { appendCallerPath } from "../filesystem/callerPath.js";
import { isMissingPathError } from "../filesystem/isMissingPathError.js";
import type { HomeStateWalk } from "../ports/DesktopApplicationSession.js";

const LSTAT_CONCURRENCY = 64;

interface PendingDirectory {
  readonly path: string;
  readonly device: bigint;
}

const pathState = (stats: BigIntStats): DesktopPathState => ({
  type: stats.isFile()
    ? "file"
    : stats.isDirectory()
      ? "directory"
      : stats.isSymbolicLink()
        ? "symlink"
        : "other",
  size: Number(stats.size),
  mode: Number(stats.mode & 0o7777n),
  mtime_ns: stats.mtimeNs.toString(),
  inode: `${stats.dev.toString()}:${stats.ino.toString()}`,
});

const statPath = async (
  path: string,
): Promise<BigIntStats | null | undefined> => {
  try {
    return await lstat(path, { bigint: true });
  } catch (cause: unknown) {
    return isMissingPathError(cause) ? null : undefined;
  }
};

interface WalkProgress {
  readonly signal: AbortSignal | undefined;
  readonly entries: Map<string, DesktopPathState>;
  readonly pending: PendingDirectory[];
  readonly mountPoints: string[];
  readonly maxEntries: number;
  truncated: boolean;
  unreadablePaths: number;
}

const listDirectory = async (
  directory: PendingDirectory,
  names: readonly string[],
  excluded: readonly string[],
  progress: WalkProgress,
): Promise<boolean> => {
  const paths = names
    .map((name) => appendCallerPath(directory.path, name))
    .filter(
      (path) => !progress.entries.has(path) && !isWithinAny(path, excluded),
    );
  let complete = true;
  for (let offset = 0; offset < paths.length; offset += LSTAT_CONCURRENCY) {
    assertArtifactReadActive(progress.signal);
    const batch = paths.slice(offset, offset + LSTAT_CONCURRENCY);
    const stats = await Promise.all(batch.map(statPath));
    for (const [index, stat] of stats.entries()) {
      const path = batch[index];
      if (path === undefined || stat === null) continue;
      if (stat === undefined) {
        progress.unreadablePaths += 1;
        complete = false;
        continue;
      }
      if (progress.entries.size >= progress.maxEntries) {
        progress.truncated = true;
        return false;
      }
      progress.entries.set(path, pathState(stat));
      if (!stat.isDirectory()) continue;
      if (stat.dev === directory.device)
        progress.pending.push({ path, device: directory.device });
      else progress.mountPoints.push(path);
    }
  }
  return complete;
};

export const walkHomeState = async (
  roots: readonly string[],
  excluded: readonly string[],
  maxEntries: number,
  signal?: AbortSignal,
): Promise<HomeStateWalk> => {
  const progress: WalkProgress = {
    signal,
    entries: new Map(),
    pending: [],
    mountPoints: [],
    maxEntries,
    truncated: false,
    unreadablePaths: 0,
  };
  const listed = new Set<string>();
  const checkedRoots = new Set<string>();
  let unreadableDirectories = 0;
  assertArtifactReadActive(signal);
  for (const root of new Set(roots)) {
    if (isWithinAny(root, excluded)) continue;
    const stats = await statPath(root);
    assertArtifactReadActive(signal);
    if (stats === undefined) {
      progress.unreadablePaths += 1;
      continue;
    }
    if (stats !== null) {
      if (progress.entries.size >= maxEntries) {
        progress.truncated = true;
        continue;
      }
      progress.entries.set(root, pathState(stats));
      if (stats.isDirectory())
        progress.pending.push({ path: root, device: stats.dev });
    }
    checkedRoots.add(root);
  }
  while (progress.pending.length > 0 && !progress.truncated) {
    assertArtifactReadActive(signal);
    const directory = progress.pending.pop();
    if (directory === undefined) break;
    let names: string[];
    try {
      names = await readdir(directory.path);
    } catch {
      unreadableDirectories += 1;
      continue;
    }
    if (await listDirectory(directory, names, excluded, progress))
      listed.add(directory.path);
  }
  assertArtifactReadActive(signal);
  return {
    entries: progress.entries,
    listed,
    roots: checkedRoots,
    truncated: progress.truncated,
    unreadableDirectories,
    uncheckedPaths: progress.unreadablePaths + progress.mountPoints.length,
    mountPoints: progress.mountPoints,
  };
};
