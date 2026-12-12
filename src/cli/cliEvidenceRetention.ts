import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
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
import { EvidenceFileError } from "../domain/evidenceErrors.js";
import {
  NonRegularFileReadError,
  RegularFileChangedError,
  RejectedRegularFileSymlink,
} from "../filesystem/RegularFile.js";
import { hashStableRegularFileDescriptor } from "../filesystem/StableFileHash.js";
import { OwnedStagedOutput } from "../filesystem/OwnedStagedOutput.js";
import {
  RetainedRegularFileCleanupFailure,
  withRegularFileCompletion,
} from "../process/RegularFileRead.js";
import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
  ArtifactResourceScope,
} from "../resources/index.js";
import { registerCliScopeCleanup } from "./cliResources.js";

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

/**
 * Cleanup that could not be confirmed: the resource, why its release
 * failed, and the exact lease that retains the release capability for
 * retry. A verification descriptor and a repair lock both report this way;
 * it is never reduced to a reason string.
 */
export interface RetainedCleanupFailure {
  readonly path: string;
  readonly cleanupCause: unknown;
  readonly cleanupLease: AnalysisCleanupLease;
}

/** One retained record: its file, size, digest and whether it was already there. */
export interface RetainedEvidenceFile {
  readonly path: string;
  readonly bytes: number;
  readonly cacheKey: string;
  readonly reused: boolean;
  /**
   * Unfinished cleanup after the record was kept (such as a repair lock
   * whose release failed). The receipt stays valid; the caller reports
   * these failures while preserving it.
   */
  readonly cleanupFailures?: readonly RetainedCleanupFailure[];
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
   * Cleanup that could not be confirmed (a verification descriptor close,
   * a repair-lock release); each lease stays with this failure for the
   * caller to report, never reduced to text.
   */
  readonly cleanupFailures?: readonly RetainedCleanupFailure[];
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
 * The cleanup-incomplete error for cleanup that could not be confirmed,
 * with each exact lease bound for retry/reporting. A record that was kept
 * before the cleanup failed keeps its published receipt on the error.
 */
export const retainedCleanupError = (
  failures: RetainedCleanupFailure | readonly RetainedCleanupFailure[],
  published?: { readonly path: string; readonly bytes: number },
): EvidenceFileError => {
  const retained = Array.isArray(failures) ? failures : [failures];
  const error = new EvidenceFileError("read", "io", {
    cause: retained[0],
    path: retained[0]?.path,
    cleanup: {
      reason: retained
        .map((failure) => errorMessage(failure.cleanupCause))
        .join("; "),
      resources: retained.map((failure) => failure.path),
    },
    ...(published === undefined ? {} : { published }),
  });
  new AnalysisCleanupLeaseGroup(
    error,
    retained.map((failure) => failure.cleanupLease),
  );
  return error;
};

const retainVerificationScope = registerCliScopeCleanup(
  "retained-evidence-verification",
  "Retained-Evidence verification cleanup failed",
);

type DigestCheck = Result<
  boolean | undefined | "changed",
  RetainedRegularFileCleanupFailure | "cancelled"
>;

/**
 * Whether the file still holds exactly the bytes its digest name claims,
 * read through the shared owned/stable regular-file path: one admitted
 * descriptor, cancellation checkpoints while hashing, a final check that
 * `path` still names the same unchanged file, and a retained cleanup owner
 * if the descriptor cannot be confirmed closed. Undefined when it vanished
 * first: that is a cache miss, not a failure. A changed, replaced, foreign,
 * or symlinked file simply does not match.
 */
const fileMatchesDigest = async (
  path: string,
  file: OwnedFile,
  digest: string,
  signal?: AbortSignal,
): Promise<DigestCheck> => {
  // The scope retries a failed descriptor close before reporting it; an
  // unresolved close stays registered with the CLI process owner.
  const resources = new ArtifactResourceScope();
  try {
    const completion = await withRegularFileCompletion(
      path,
      async (handle, stats) => {
        if (
          !isOwnedEntry(stats) ||
          stats.ino !== file.ino ||
          stats.size !== file.bytes
        )
          return false;
        const hashed = await hashStableRegularFileDescriptor(
          { handle, initial: stats },
          path,
          {
            symlinks: "reject",
            ...(signal === undefined ? {} : { signal }),
          },
        );
        return hashed.bytes === file.bytes && hashed.sha256 === digest;
      },
      {
        symlinks: "reject",
        resources,
        ...(signal === undefined ? {} : { signal }),
      },
    );
    return completion.cancellation === undefined
      ? ok(completion.value)
      : err("cancelled");
  } catch (cause: unknown) {
    if (cause instanceof RetainedRegularFileCleanupFailure) {
      retainVerificationScope(resources);
      return err(cause);
    }
    if (signal?.aborted === true) return err("cancelled");
    if (isMissing(cause)) return ok(undefined);
    // A file that changed under the reader (a concurrent renewal touches
    // mtime) is not a confirmed mismatch; the caller re-verifies it.
    if (cause instanceof RegularFileChangedError) return ok("changed");
    if (
      cause instanceof NonRegularFileReadError ||
      cause instanceof RejectedRegularFileSymlink
    )
      return ok(false);
    throw cause;
  }
};

/**
 * Atomically claim the exact damaged file for removal by renaming it aside:
 * only one concurrent repair can move a given file, so no run can delete a
 * valid replacement another run just published. If the rename instead moved
 * that replacement (or a foreign entry), it is restored without clobbering
 * whatever now holds the name, and the caller re-checks the name.
 */
const claimDamaged = async (
  path: string,
  file: OwnedFile,
  digest: string,
  signal?: AbortSignal,
): Promise<"claimed" | "gone" | "replaced" | "foreign"> => {
  const quarantine = `${path}.repair-${randomUUID()}`;
  try {
    await rename(path, quarantine);
  } catch (cause: unknown) {
    if (isMissing(cause)) return "gone";
    throw cause;
  }
  // Stamp the quarantine so eviction ages it from the claim, not from the
  // record's last use; identity is read from the pre-stamp metadata.
  const stats = await lstat(quarantine).catch(() => undefined);
  const claimed =
    stats !== undefined && stats.isFile() && isOwnedEntry(stats)
      ? { bytes: stats.size, ino: stats.ino, mtimeMs: stats.mtimeMs }
      : stats === undefined
        ? undefined
        : "foreign";
  if (stats !== undefined && stats.isFile()) {
    const stamped = new Date();
    await utimes(quarantine, stamped, stamped).catch(() => {});
  }
  if (
    claimed !== undefined &&
    claimed !== "foreign" &&
    sameFile(claimed, file)
  ) {
    await rm(quarantine, { force: true }).catch(() => {});
    return "claimed";
  }
  if (claimed === undefined || claimed === "foreign") {
    // A foreign entry is never deleted or restored over a publisher; it
    // stays in quarantine, preserved, and the caller refuses the name.
    return "foreign";
  }
  try {
    await link(quarantine, path);
    await rm(quarantine, { force: true }).catch(() => {});
  } catch (cause: unknown) {
    if ((cause as { readonly code?: unknown }).code !== "EEXIST") {
      // Hard-link restore is unavailable; leave the moved record in
      // quarantine rather than rename over a concurrent publisher.
      return "replaced";
    }
    // Another record holds the name now; drop the moved copy only when it
    // is itself a valid record, otherwise leave it rather than delete data.
    const matches = await fileMatchesDigest(
      quarantine,
      claimed,
      digest,
      signal,
    );
    if (!matches.ok && matches.error !== "cancelled") throw matches.error;
    if (matches.ok && matches.value === true)
      await rm(quarantine, { force: true }).catch(() => {});
  }
  return "replaced";
};

/** How long repair residue may sit before eviction reclaims it. */
const REPAIR_RESIDUE_STALE_MS = 60_000;

/**
 * Failed repair-lock releases stay owned here for retry: the next retention
 * or renewal call retries them, and the CLI process owner retries at close.
 */
const lockResources = new ArtifactResourceScope();
const retainLockScope = registerCliScopeCleanup(
  "retained-evidence-repair-lock",
  "Retained-Evidence repair-lock cleanup failed",
);
const retryPendingLockCleanup = async (): Promise<void> => {
  // Each pending failure was already reported with its lease when it
  // happened; a still-failing retry stays owned for the process close.
  if (lockResources.hasPending)
    await lockResources.retryCleanup().catch(() => {});
};

/** One held repair lock; release reports unfinished cleanup, never hides it. */
interface RepairLock {
  release(): Promise<RetainedCleanupFailure | undefined>;
}

/**
 * Coordinate repair of one record across runs with a lock directory beside
 * it, so a stale repair can never move or delete a valid replacement another
 * run published. Undefined when another run holds the lock: the caller
 * retains nothing and falls back, rather than racing the repair. A lock
 * left by a dead holder is never stolen (a takeover cannot distinguish it
 * from a successor's fresh lock); it blocks repair until removed manually,
 * as with the configuration lock. Release goes through the owned staged
 * output the configuration lock uses, so a failed removal keeps its exact
 * owner for retry instead of leaving a stuck lock behind a success report.
 */
const acquireRepairLock = async (
  path: string,
  waitMs = 0,
  signal?: AbortSignal,
): Promise<RepairLock | undefined> => {
  const lock = `${path}.lock`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (cause: unknown) {
      if ((cause as { readonly code?: unknown }).code !== "EEXIST") throw cause;
      if (Date.now() >= deadline || signal?.aborted === true) return undefined;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  const owner = await OwnedStagedOutput.create(lock);
  const generation = (await lstat(lock).catch(() => undefined))?.ino;
  const lease = new AnalysisCleanupLease(async () => {
    // Release only this generation; a replaced lock belongs to its holder,
    // and a vanished one is already released. Any other lookup failure
    // keeps this owner pending: absence was not confirmed.
    const stats = await lstat(lock).catch((cause: unknown) => {
      if (isMissing(cause)) return undefined;
      throw cause;
    });
    if (
      stats === undefined ||
      (generation !== undefined && stats.ino !== generation)
    )
      return;
    await owner.close();
  }, [lock]);
  const resource = { kind: "lease", resource: lock, lease } as const;
  return {
    release: async () => {
      const attempt = await lockResources.release(resource);
      if (attempt.kind === "released") return undefined;
      retainLockScope(lockResources);
      return { path: lock, cleanupCause: attempt.cause, cleanupLease: lease };
    },
  };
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
 * removed is left for a later run. A repair lock whose release fails keeps
 * its owner for retry and is returned for the caller to report.
 */
const evict = async (
  directory: string,
  keep: string,
  capBytes: number,
  now: number,
): Promise<readonly RetainedCleanupFailure[]> => {
  const cleanupFailures: RetainedCleanupFailure[] = [];
  const entries: { name: string; bytes: number; used: number }[] = [];
  for (const name of await readdir(directory)) {
    // Quarantined records from a dead holder are reclaimed once stale, so
    // repair residue stays inside the cap's reach. Only the exact names
    // claimDamaged generates are touched, and only as plain files.
    if (
      /^[0-9a-f]{64}\.json\.repair-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(
        name,
      )
    ) {
      const residue = await lstat(join(directory, name)).catch(() => undefined);
      if (
        residue !== undefined &&
        residue.isFile() &&
        isOwnedEntry(residue) &&
        // Rename refreshes ctime, so an active claim never looks stale
        // from the record's old mtime.
        now - Math.max(residue.mtimeMs, residue.ctimeMs) >
          REPAIR_RESIDUE_STALE_MS
      )
        await rm(join(directory, name), { force: true }).catch(() => {});
      continue;
    }
    if (!RETAINED_NAME.test(name)) continue;
    const stats = await lstat(join(directory, name)).catch(() => undefined);
    if (stats === undefined || !stats.isFile() || !isOwnedEntry(stats))
      continue;
    entries.push({ name, bytes: stats.size, used: stats.mtimeMs });
  }
  const remove = async (entry: (typeof entries)[number]): Promise<boolean> => {
    const path = join(directory, entry.name);
    // Removal takes the record's repair lock, so eviction cannot unlink a
    // replacement a concurrent repair just published; a held lock skips it.
    const lock = await acquireRepairLock(path).catch(() => undefined);
    if (lock === undefined) return false;
    try {
      const current = await lstat(path).catch(() => undefined);
      if (current === undefined || current.mtimeMs !== entry.used) return false;
      return await rm(path, { force: true }).then(
        () => true,
        () => false,
      );
    } finally {
      const failure = await lock.release();
      if (failure !== undefined) cleanupFailures.push(failure);
    }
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
  return cleanupFailures;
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
  /** Invocation cancellation: stops verification, repair, and renewal. */
  readonly signal?: AbortSignal;
}): Promise<Result<RetainedEvidenceFile, RetentionStop<Committed>>> => {
  const { directory, capBytes } = input.retention;
  const { cacheKey } = input;
  const name = `${cacheKey}.json`;
  if (!RETAINED_NAME.test(name))
    return err({ reason: `${cacheKey} is not a SHA-256 digest.` });
  const tooLarge = (bytes: number): RetentionStop<Committed> => ({
    reason: `The complete Evidence (${String(bytes)} bytes) is larger than the retained-Evidence cache (${String(capBytes)} bytes).`,
  });
  if (input.completeBytes > capBytes) return err(tooLarge(input.completeBytes));
  const now = input.now ?? Date.now();
  try {
    await retryPendingLockCleanup();
    const checked = await admitDirectory(
      directory,
      input.inputPath,
      input.rejectResolvedDirectory,
    );
    if (!checked.ok) return err({ reason: checked.error });
    const admitted = checked.value;
    const path = join(admitted, name);
    let releaseLock: RepairLock | undefined;
    const reuseOnce = async (): Promise<
      | Result<RetainedEvidenceFile, RetentionStop<Committed>>
      | { readonly damaged: OwnedFile }
      | "changed"
      | undefined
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
      // A damaged record is a cache miss, never a success receipt. It is
      // claimed by atomic rename, so a valid record a concurrent run just
      // installed at this name is restored, never deleted.
      const matches = await fileMatchesDigest(
        path,
        file,
        cacheKey,
        input.signal,
      );
      if (!matches.ok)
        return err(
          matches.error === "cancelled"
            ? { reason: "Retained-Evidence verification was cancelled." }
            : {
                reason: `The retained-Evidence record could not be verified: ${errorMessage(matches.error.cleanupCause)}`,
                cleanupFailures: [matches.error],
              },
        );
      if (matches.value === undefined) return undefined;
      if (matches.value === "changed") return "changed";
      if (!matches.value) return { damaged: file };
      const cancelled = (): boolean => input.signal?.aborted === true;
      if (cancelled())
        return err({ reason: "Retained-Evidence verification was cancelled." });
      // Renew under the record lock so eviction cannot unlink the record
      // between its mtime check and removal after this receipt is issued.
      const lock =
        releaseLock === undefined
          ? await acquireRepairLock(path, 2_000, input.signal)
          : undefined;
      if (releaseLock === undefined && lock === undefined)
        return err({
          reason: `Another run is repairing the retained-Evidence record. If no repair is active, remove the empty lock directory ${path}.lock and retry.`,
        });
      const remainingFile = {
        path,
        bytes: file.bytes,
        cacheKey,
        reused: true,
      };
      // Cancellation can arrive while waiting for the lock and the holder
      // can release it before the retry: recheck before renewing, and
      // still report a lock release that cannot be confirmed.
      if (lock !== undefined && cancelled()) {
        const releaseFailure = await lock.release();
        return err({
          reason: "Retained-Evidence verification was cancelled.",
          ...(releaseFailure === undefined
            ? {}
            : {
                cleanupFailures: [releaseFailure],
                fileRemains: true as const,
                remainingFile,
              }),
        });
      }
      let changed = false;
      let renewFailure: unknown;
      try {
        const current = await ownedFile(path);
        if (
          current === undefined ||
          current === "foreign" ||
          !sameFile(current, file)
        )
          changed = true;
        else await renew(path, now);
      } catch (cause: unknown) {
        renewFailure = cause;
      }
      const releaseFailure = await lock?.release();
      if (releaseFailure !== undefined)
        return err({
          reason: `The retained-Evidence repair lock could not be released: ${errorMessage(releaseFailure.cleanupCause)}${renewFailure === undefined ? "" : ` Renewal also failed: ${errorMessage(renewFailure)}`}`,
          cleanupFailures: [releaseFailure],
          ...(changed || renewFailure !== undefined
            ? {}
            : { fileRemains: true as const, remainingFile }),
        });
      if (renewFailure !== undefined) throw renewFailure;
      return changed
        ? "changed"
        : ok({ path, bytes: file.bytes, cacheKey, reused: true });
    };
    const reuse = async () => {
      // A concurrent renewal can change mtime mid-verification; re-verify
      // the fresh file rather than treating an unstable read as damage.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const result = await reuseOnce();
        if (result !== "changed") return result;
      }
      return err({
        reason: "The retained-Evidence record kept changing while verified.",
      });
    };
    let kept:
      | Result<RetainedEvidenceFile, RetentionStop<Committed>>
      | { readonly damaged: OwnedFile }
      | undefined = await reuse();
    const attempt = async () => {
      // Attempts cover a damaged record another run left at the name, lock
      // acquisition and revalidation, and the rewrite under the lock.
      for (
        let attempt = 0;
        (kept === undefined || "damaged" in kept) && attempt < 4;
        attempt += 1
      ) {
        if (kept !== undefined && "damaged" in kept) {
          if (releaseLock === undefined) {
            releaseLock = await acquireRepairLock(path);
            if (releaseLock === undefined)
              return err({
                reason: `Another run is repairing the retained-Evidence record. If no repair is active, remove the empty lock directory ${path}.lock and retry.`,
              });
            // The record may have been repaired while the lock was taken.
            kept = await reuse();
            continue;
          }
          const claim = await claimDamaged(
            path,
            kept.damaged,
            cacheKey,
            input.signal,
          ).catch((cause: unknown) => {
            if (cause instanceof RetainedRegularFileCleanupFailure)
              return cause;
            throw cause;
          });
          if (claim instanceof RetainedRegularFileCleanupFailure)
            return err({
              reason: `The retained-Evidence record could not be verified: ${errorMessage(claim.cleanupCause)}`,
              cleanupFailures: [claim],
            });
          if (claim === "foreign")
            return err({
              reason:
                "A file that is not a retained Evidence record holds its name.",
            });
          kept = undefined;
        }
        if (input.signal?.aborted === true)
          return err({
            reason: "Retained-Evidence verification was cancelled.",
          });
        // Publication and any oversized rollback hold the record lock, so
        // another invocation cannot verify and receipt the bundle between
        // them and then lose it to the rollback.
        if (releaseLock === undefined) {
          releaseLock = await acquireRepairLock(path);
          if (releaseLock === undefined)
            return err({
              reason: `Another run is repairing the retained-Evidence record. If no repair is active, remove the empty lock directory ${path}.lock and retry.`,
            });
        }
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
      return kept;
    };
    let attemptFailure: unknown;
    try {
      kept = await attempt();
    } catch (cause: unknown) {
      attemptFailure = cause;
    }
    // A lock whose release fails keeps its owner for retry; the failure is
    // reported with the outcome, preserving any receipt already published.
    const cleanupFailures: RetainedCleanupFailure[] = [];
    const releaseFailure = await releaseLock?.release();
    if (releaseFailure !== undefined) cleanupFailures.push(releaseFailure);
    if (attemptFailure !== undefined) {
      if (cleanupFailures.length === 0) throw attemptFailure;
      return err({
        reason: `The retained-Evidence cache could not be used: ${errorMessage(attemptFailure)}`,
        cleanupFailures,
      });
    }
    if (kept !== undefined && "damaged" in kept) kept = undefined;
    kept ??= err({
      reason: "The retained Evidence file could not be written.",
    });
    if (kept.ok && input.signal?.aborted !== true)
      cleanupFailures.push(
        ...(await evict(admitted, name, capBytes, now).catch(() => [])),
      );
    if (cleanupFailures.length > 0)
      kept = kept.ok
        ? ok({ ...kept.value, cleanupFailures })
        : err({
            ...kept.error,
            cleanupFailures: [
              ...(kept.error.cleanupFailures ?? []),
              ...cleanupFailures,
            ],
          });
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
 * Best-effort except for cleanup that could not be confirmed (a failed
 * verification-descriptor close, a failed repair-lock release), whose
 * owners are returned instead of being discarded.
 */
export const renewRetainedEvidence = async (
  path: string,
  retention: CliEvidenceRetention | undefined,
  now = Date.now(),
  signal?: AbortSignal,
): Promise<readonly RetainedCleanupFailure[] | undefined> => {
  if (retention === undefined || !RETAINED_NAME.test(basename(path)))
    return undefined;
  await retryPendingLockCleanup();
  // Compare the directories as the filesystem resolves them.
  const [parent, cache] = await Promise.all([
    realpath(dirname(resolve(path))).catch(() => undefined),
    realpath(retention.directory).catch(() => undefined),
  ]);
  if (parent === undefined || parent !== cache) return undefined;
  const absolute = join(parent, basename(path));
  const lock = await acquireRepairLock(absolute, 2_000, signal).catch(
    () => undefined,
  );
  if (lock === undefined) return undefined;
  const failures: RetainedCleanupFailure[] = [];
  const verification = await renewVerified(absolute, now, signal);
  if (verification !== undefined) failures.push(verification);
  const releaseFailure = await lock.release();
  if (releaseFailure !== undefined) failures.push(releaseFailure);
  return failures.length === 0 ? undefined : failures;
};

const renewVerified = async (
  absolute: string,
  now: number,
  signal?: AbortSignal,
): Promise<RetainedRegularFileCleanupFailure | undefined> => {
  const file = await ownedFile(absolute).catch(() => undefined);
  if (file === undefined || file === "foreign") return undefined;
  // A damaged record is not renewed; the next retention call repairs it.
  // Cancellation stops the verification read and never renews afterwards.
  // Only a failed descriptor close escapes the best-effort contract: its
  // cleanup owner is returned for the caller to report.
  const matches = await fileMatchesDigest(
    absolute,
    file,
    basename(absolute).slice(0, -".json".length),
    signal,
  ).catch(() => undefined);
  if (matches === undefined) return undefined;
  if (!matches.ok)
    return matches.error === "cancelled" ? undefined : matches.error;
  if (matches.value === true && signal?.aborted !== true)
    await renew(absolute, now).catch(() => {});
  return undefined;
};
