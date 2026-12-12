import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rm,
  utimes,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { CLI_RETAINED_EVIDENCE_MAX_AGE_MS } from "../domain/analysisResourceLimits.js";
import type { Evidence } from "../domain/evidence.js";
import type { EvidenceBundle } from "../domain/evidenceBundle.js";
import { canonicalJsonParts, jsonParts } from "../domain/jsonSerialization.js";
import { err, ok, type Result } from "../domain/result.js";
import { isPathWithinRoot } from "../domain/localPath.js";
import { canonicalCallerPath } from "../filesystem/canonicalCallerPath.js";
import { reaCacheDirectory } from "../filesystem/cacheDirectory.js";
import { errorMessage } from "../kernel/errorMessage.js";

/** Where one invocation may retain over-budget Evidence, and how much. */
export interface CliEvidenceRetention {
  /** The private per-user directory, `rea/evidence` under the cache root. */
  readonly directory: string;
  /** Total bytes the directory may hold; above 0. */
  readonly capBytes: number;
}

/** The per-run opt-out switch. */
export const NO_RETAIN_FLAG = "--no-retain";

/** The retained-Evidence directory under the platform's per-user cache root. */
export const cliRetainedEvidenceDirectory = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): string => reaCacheDirectory(environment, platform, "evidence");

/**
 * The public record_sha256 receipt: SHA-256 of the complete parent's exact JSON.
 * It preserves caller-input paths and local subject metadata omitted from the
 * semantic Evidence ID. The bundle cache key separately covers source records.
 */
export const retainedEvidenceDigest = (evidence: Evidence): string =>
  retainedJsonDigest(jsonParts(evidence));

/** Hash the same canonical bytes the bundle writer publishes, including sources. */
export const retainedEvidenceBundleDigest = (bundle: EvidenceBundle): string =>
  retainedJsonDigest(canonicalJsonParts(bundle));

const retainedJsonDigest = (parts: Iterable<string>): string => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part, "utf8");
  return hash.digest("hex");
};

/** A retained bundle is named by its complete bundle digest. */
const RETAINED_NAME = /^[0-9a-f]{64}\.json$/u;

/** One retained record: its file, size, digest and whether it was already there. */
export interface RetainedEvidenceFile {
  readonly path: string;
  readonly bytes: number;
  readonly cacheKey: string;
  readonly reused: boolean;
}

/**
 * Why nothing was retained. `committed` carries the writer's failure when
 * the file was published but a later step (staging cleanup, cancellation)
 * failed; `cleanupIncomplete` carries a pre-commit failure whose staging
 * cleanup stayed incomplete. In both cases the caller reports that failure
 * and its cleanup owner.
 */
export interface RetentionStop<Committed> {
  readonly reason: string;
  readonly committed?: Committed;
  readonly cleanupIncomplete?: Committed;
  /**
   * True when the file was published and remains on disk because a post-write
   * removal (such as discarding an oversized bundle) failed; the caller must
   * retain the published file's receipt.
   */
  readonly fileRemains?: true;
  /** Surviving file receipt details when `fileRemains` is true. */
  readonly remainingFile?: RetainedEvidenceFile;
}

/** The writer's outcome: the bytes it published, that the name exists, or a stop. */
export type RetentionWrite<Committed> = Result<
  { readonly bytes: number },
  "exists" | RetentionStop<Committed>
>;

const isMissing = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  (cause as { readonly code?: unknown }).code === "ENOENT";

const isOwnedEntry = (stats: { readonly uid: number }): boolean =>
  // Only POSIX hosts expose user IDs; elsewhere the cache root's ACLs apply.
  typeof process.getuid !== "function" || stats.uid === process.getuid();

/**
 * Create the directory privately (0700), and admit it only when it is a real
 * directory this user owns, never a symbolic link. Our own directory is
 * tightened to 0700 if something loosened it.
 */
const admitDirectory = async (
  directory: string,
  inputPath: string | undefined,
  rejectResolvedDirectory: ((path: string) => string | undefined) | undefined,
): Promise<Result<string, string>> => {
  // Resolve only this invocation's target, never paths from imported Evidence.
  // Even creating an empty cache changes the digest of a directory input.
  const target =
    inputPath === undefined ? undefined : await realpath(inputPath);
  const reject = (path: string) =>
    target !== undefined && isPathWithinRoot(target, path)
      ? "The retained-Evidence cache is inside the input directory. Choose a cache outside the input or use --detail complete."
      : rejectResolvedDirectory?.(path);
  if (target !== undefined) {
    const reason = reject(await canonicalCallerPath(directory));
    if (reason !== undefined) return err(reason);
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stats = await lstat(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink() || !isOwnedEntry(stats))
    return err(
      "The retained-Evidence cache directory is not a private directory this user owns.",
    );
  // Check the actual directory before changing permissions or evicting files.
  const resolved = await realpath(directory);
  const reason = reject(resolved);
  if (reason !== undefined) return err(reason);
  if (typeof process.getuid === "function" && (stats.mode & 0o077) !== 0)
    await chmod(resolved, 0o700);
  return ok(resolved);
};

/** A regular file this user owns at `path`; undefined when absent. */
interface OwnedFile {
  readonly bytes: number;
  readonly ino: number;
  readonly mtimeMs: number;
}

const ownedFile = async (
  path: string,
): Promise<OwnedFile | "foreign" | undefined> => {
  const stats = await lstat(path).catch((cause: unknown) => {
    if (isMissing(cause)) return undefined;
    throw cause;
  });
  if (stats === undefined) return undefined;
  return stats.isFile() && !stats.isSymbolicLink() && isOwnedEntry(stats)
    ? { bytes: stats.size, ino: stats.ino, mtimeMs: stats.mtimeMs }
    : "foreign";
};

const sameFile = (left: OwnedFile, right: OwnedFile): boolean =>
  left.ino === right.ino &&
  left.mtimeMs === right.mtimeMs &&
  left.bytes === right.bytes;

/**
 * Whether the file still holds exactly the bytes its digest name claims.
 * Undefined when it vanished first: that is a cache miss, not a failure.
 */
const fileMatchesDigest = async (
  path: string,
  file: OwnedFile,
  digest: string,
): Promise<boolean | undefined> => {
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  ).catch((cause: unknown) => {
    if (isMissing(cause)) return undefined;
    throw cause;
  });
  if (handle === undefined) return undefined;
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || !isOwnedEntry(stats) || stats.ino !== file.ino)
      return false;
    const hash = createHash("sha256");
    let read = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      read += chunk.length;
      if (read > file.bytes) return false;
      hash.update(chunk);
    }
    return read === file.bytes && hash.digest("hex") === digest;
  } finally {
    await handle.close();
  }
};

/** Renew a retained record's age: it was used now. Its bytes never change. */
const renew = async (path: string, now: number): Promise<void> => {
  const used = new Date(now);
  await utimes(path, used, used);
};

/**
 * Remove retained records unused for longer than the maximum age, then the
 * least recently used until the directory fits `capBytes`. Only regular files
 * named like a retained record are considered, never the record just kept.
 * Each removal first checks that the record was not used since it was
 * listed, so a concurrent run's renewal keeps it; a file that cannot be
 * removed is left for a later run.
 */
const evict = async (
  directory: string,
  keep: string,
  capBytes: number,
  now: number,
): Promise<void> => {
  const entries: { name: string; bytes: number; used: number }[] = [];
  for (const name of await readdir(directory)) {
    if (!RETAINED_NAME.test(name)) continue;
    const stats = await lstat(join(directory, name)).catch(() => undefined);
    if (stats === undefined || !stats.isFile() || !isOwnedEntry(stats))
      continue;
    entries.push({ name, bytes: stats.size, used: stats.mtimeMs });
  }
  const remove = async (entry: (typeof entries)[number]): Promise<boolean> => {
    const path = join(directory, entry.name);
    const current = await lstat(path).catch(() => undefined);
    if (current === undefined || current.mtimeMs !== entry.used) return false;
    return rm(path, { force: true }).then(
      () => true,
      () => false,
    );
  };
  let total = 0;
  const live: typeof entries = [];
  for (const entry of entries) {
    const expired =
      entry.name !== keep &&
      now - entry.used > CLI_RETAINED_EVIDENCE_MAX_AGE_MS;
    if (expired && (await remove(entry))) continue;
    live.push(entry);
    total += entry.bytes;
  }
  live.sort((left, right) => left.used - right.used);
  for (const entry of live) {
    if (total <= capBytes) break;
    if (entry.name === keep) continue;
    if (await remove(entry)) total -= entry.bytes;
  }
};

/**
 * Keep one over-budget record recoverable in the private cache. A record or
 * bundle larger than the cache, an unusable directory, or a failed write
 * retains nothing and says why; it never fails the analysis. `write`
 * publishes the bundle with the Evidence bundle writer, which creates the
 * file exclusively (0600) and refuses an existing name.
 */
export const retainCliEvidence = async <Committed>(input: {
  readonly cacheKey: string;
  readonly completeBytes: number;
  readonly retention: CliEvidenceRetention;
  readonly inputPath?: string | undefined;
  readonly write: (path: string) => Promise<RetentionWrite<Committed>>;
  readonly rejectResolvedDirectory?: (directory: string) => string | undefined;
  readonly now?: number;
}): Promise<Result<RetainedEvidenceFile, RetentionStop<Committed>>> => {
  const { directory, capBytes } = input.retention;
  const { cacheKey } = input;
  const name = `${cacheKey}.json`;
  if (!RETAINED_NAME.test(name))
    return err({ reason: `${cacheKey} is not a SHA-256 digest.` });
  const tooLarge = (bytes: number) => ({
    reason: `The complete Evidence (${String(bytes)} bytes) is larger than the retained-Evidence cache (${String(capBytes)} bytes).`,
  });
  if (input.completeBytes > capBytes) return err(tooLarge(input.completeBytes));
  const now = input.now ?? Date.now();
  try {
    const checked = await admitDirectory(
      directory,
      input.inputPath,
      input.rejectResolvedDirectory,
    );
    if (!checked.ok) return err({ reason: checked.error });
    const admitted = checked.value;
    const path = join(admitted, name);
    const reuse = async (): Promise<
      Result<RetainedEvidenceFile, RetentionStop<Committed>> | undefined
    > => {
      const file = await ownedFile(path);
      if (file === undefined) return undefined;
      if (file === "foreign")
        return err({
          reason:
            "A file that is not a retained Evidence record holds its name.",
        });
      // A prior invocation may have kept the bundle with a larger cap.
      // Its cited source records count towards the current invocation's cap.
      if (file.bytes > capBytes) return err(tooLarge(file.bytes));
      // A damaged record is a cache miss, never a success receipt. Only the
      // exact file that failed verification is removed, so a valid record a
      // concurrent run just installed at this name is left for the retry.
      const matches = await fileMatchesDigest(path, file, cacheKey);
      if (matches === undefined) return undefined;
      if (!matches) {
        const current = await ownedFile(path);
        if (
          current !== undefined &&
          current !== "foreign" &&
          sameFile(current, file)
        )
          await rm(path, { force: true });
        return undefined;
      }
      await renew(path, now);
      return ok({ path, bytes: file.bytes, cacheKey, reused: true });
    };
    let kept = await reuse();
    // A second attempt covers a damaged record another run left at the name:
    // reuse removes it, and the retry writes this bundle in its place.
    for (let attempt = 0; kept === undefined && attempt < 2; attempt += 1) {
      const written = await input.write(path);
      if (written.ok && written.value.bytes > capBytes) {
        // The bundle, with the sources it cites, outgrew the cache.
        try {
          await rm(path, { force: true });
        } catch (cause: unknown) {
          return err({
            reason: `The oversized retained-Evidence bundle (${String(written.value.bytes)} bytes) is larger than the retained-Evidence cache (${String(capBytes)} bytes) and could not be removed: ${errorMessage(cause)}`,
            fileRemains: true,
            remainingFile: {
              path,
              bytes: written.value.bytes,
              cacheKey,
              reused: false,
            },
          });
        }
        return err(tooLarge(written.value.bytes));
      }
      // Another run kept the same record between the check and the write.
      kept = written.ok
        ? ok({ path, bytes: written.value.bytes, cacheKey, reused: false })
        : written.error === "exists"
          ? await reuse()
          : err(written.error);
    }
    kept ??= err({
      reason: "The retained Evidence file could not be written.",
    });
    if (kept.ok) await evict(admitted, name, capBytes, now).catch(() => {});
    return kept;
  } catch (cause: unknown) {
    return err({
      reason: `The retained-Evidence cache could not be used: ${errorMessage(cause)}`,
    });
  }
};

/**
 * A read through `rea inspect-analysis-view` uses a retained record, so it
 * renews the record's age as a repeat run does. Only a record file in this
 * invocation's cache directory is touched; anything else is left alone.
 */
export const renewRetainedEvidence = async (
  path: string,
  retention: CliEvidenceRetention | undefined,
  now = Date.now(),
): Promise<void> => {
  if (retention === undefined || !RETAINED_NAME.test(basename(path))) return;
  // Compare the directories as the filesystem resolves them.
  const [parent, cache] = await Promise.all([
    realpath(dirname(resolve(path))).catch(() => undefined),
    realpath(retention.directory).catch(() => undefined),
  ]);
  if (parent === undefined || parent !== cache) return;
  const absolute = join(parent, basename(path));
  const file = await ownedFile(absolute).catch(() => undefined);
  // A damaged record is not renewed; the next retention call repairs it.
  if (
    file !== undefined &&
    file !== "foreign" &&
    (await fileMatchesDigest(
      absolute,
      file,
      basename(path).slice(0, -".json".length),
    ).catch(() => false))
  )
    await renew(absolute, now).catch(() => {});
};
