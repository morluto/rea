import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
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
import { withOwnedRegularFile } from "../filesystem/OwnedRegularFile.js";
import { hashStableRegularFileDescriptor } from "../filesystem/StableFileHash.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { ArtifactResourceScope } from "../resources/index.js";
import { registerCliScopeCleanup } from "./cliResources.js";

export interface CliEvidenceRetention {
  readonly directory: string;
  readonly capBytes: number;
}

export const NO_RETAIN_FLAG = "--no-retain";

export const cliRetainedEvidenceDirectory = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): string => reaCacheDirectory(environment, platform, "evidence");

export const retainedEvidenceDigest = (evidence: Evidence): string =>
  retainedJsonDigest(jsonParts(evidence));

export const retainedEvidenceBundleDigest = (bundle: EvidenceBundle): string =>
  retainedJsonDigest(canonicalJsonParts(bundle));

const retainedJsonDigest = (parts: Iterable<string>): string => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part, "utf8");
  return hash.digest("hex");
};

const RETAINED_NAME = /^[0-9a-f]{64}\.json$/u;

export interface RetainedEvidenceFile {
  readonly path: string;
  readonly bytes: number;
  readonly cacheKey: string;
  readonly reused: boolean;
}

export interface RetentionStop<Committed> {
  readonly reason: string;
  readonly committed?: Committed;
  readonly cleanupIncomplete?: Committed;
  readonly fileRemains?: true;
  readonly remainingFile?: RetainedEvidenceFile;
}

export type RetentionWrite<Committed> = Result<
  { readonly bytes: number },
  "exists" | RetentionStop<Committed>
>;

const isMissing = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  (cause as { readonly code?: unknown }).code === "ENOENT";

const isOwnedEntry = (stats: { readonly uid: number }): boolean =>
  typeof process.getuid !== "function" || stats.uid === process.getuid();

const admitDirectory = async (
  directory: string,
  inputPaths: readonly string[],
  rejectResolvedDirectory: ((path: string) => string | undefined) | undefined,
): Promise<Result<string, string>> => {
  const targets: string[] = [];
  for (const path of new Set(inputPaths))
    targets.push(await canonicalCallerPath(path));
  const reject = (path: string) =>
    targets.some((target) => isPathWithinRoot(target, path))
      ? "The retained-Evidence cache is inside the input directory. Choose a cache outside the input or use --no-retain."
      : rejectResolvedDirectory?.(path);
  if (targets.length > 0) {
    const reason = reject(await canonicalCallerPath(directory));
    if (reason !== undefined) return err(reason);
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stats = await lstat(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink() || !isOwnedEntry(stats))
    return err(
      "The retained-Evidence cache directory is not a private directory this user owns.",
    );
  const resolved = await realpath(directory);
  const reason = reject(resolved);
  if (reason !== undefined) return err(reason);
  if (typeof process.getuid === "function" && (stats.mode & 0o077) !== 0)
    await chmod(resolved, 0o700);
  return ok(resolved);
};

const retainVerificationCleanup = registerCliScopeCleanup(
  "retained-evidence-verification",
  "Retained Evidence verification cleanup failed",
);

const verifyAndRenewRetainedFile = async (
  path: string,
  cacheKey: string,
  capBytes: number,
  now: number,
): Promise<Result<number, { readonly reason: string }> | undefined> => {
  const options = { symlinks: "reject" as const };
  const verified = await withOwnedRegularFile(
    path,
    {
      ...options,
      retainFailedClose: (owner) => {
        const scope = new ArtifactResourceScope();
        scope.forCloseOwners().retain(owner, path);
        retainVerificationCleanup(scope);
      },
    },
    async (source) => {
      if (!isOwnedEntry(source.initial))
        return err({
          reason:
            "A file that is not a retained Evidence record holds its name.",
        });
      const capacityRefusal = retainedEvidenceCapacityRefusal(
        source.initial.size,
        capBytes,
      );
      if (capacityRefusal !== undefined) return err(capacityRefusal);
      const { sha256, bytes } = await hashStableRegularFileDescriptor(
        source,
        path,
        options,
      );
      return sha256 === cacheKey
        ? ok(bytes)
        : err({
            reason:
              "The retained Evidence bundle no longer matches its SHA-256 digest.",
          });
    },
  ).catch((cause: unknown) => {
    if (isMissing(cause)) return undefined;
    throw cause;
  });
  if (verified?.ok) {
    const used = new Date(now);
    await utimes(path, used, used);
  }
  return verified;
};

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

export const retainedEvidenceCapacityRefusal = (
  bytes: number,
  capBytes: number,
): { readonly reason: string } | undefined =>
  bytes > capBytes
    ? {
        reason: `The complete Evidence (${String(bytes)} bytes) is larger than the retained-Evidence cache (${String(capBytes)} bytes).`,
      }
    : undefined;

export const retainCliEvidence = async <Committed>(input: {
  readonly cacheKey: string;
  readonly completeBytes: number;
  readonly retention: CliEvidenceRetention;
  readonly inputPaths?: readonly string[];
  readonly write: (path: string) => Promise<RetentionWrite<Committed>>;
  readonly rejectResolvedDirectory?: (directory: string) => string | undefined;
  readonly now?: number;
}): Promise<Result<RetainedEvidenceFile, RetentionStop<Committed>>> => {
  const { directory, capBytes } = input.retention;
  const { cacheKey } = input;
  const name = `${cacheKey}.json`;
  if (!RETAINED_NAME.test(name))
    return err({ reason: `${cacheKey} is not a SHA-256 digest.` });
  const capacityRefusal = retainedEvidenceCapacityRefusal(
    input.completeBytes,
    capBytes,
  );
  if (capacityRefusal !== undefined) return err(capacityRefusal);
  const now = input.now ?? Date.now();
  try {
    const checked = await admitDirectory(
      directory,
      input.inputPaths ?? [],
      input.rejectResolvedDirectory,
    );
    if (!checked.ok) return err({ reason: checked.error });
    const admitted = checked.value;
    const path = join(admitted, name);
    const reuse = async (): Promise<
      Result<RetainedEvidenceFile, RetentionStop<Committed>> | undefined
    > => {
      const verified = await verifyAndRenewRetainedFile(
        path,
        cacheKey,
        capBytes,
        now,
      );
      return verified?.ok
        ? ok({ path, bytes: verified.value, cacheKey, reused: true })
        : verified;
    };
    let kept = await reuse();
    if (kept === undefined) {
      const written = await input.write(path);
      const capacityRefusal = written.ok
        ? retainedEvidenceCapacityRefusal(written.value.bytes, capBytes)
        : undefined;
      if (written.ok && capacityRefusal !== undefined) {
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
        return err(capacityRefusal);
      }
      kept = written.ok
        ? ok({ path, bytes: written.value.bytes, cacheKey, reused: false })
        : written.error === "exists"
          ? ((await reuse()) ??
            err({ reason: "The retained Evidence file could not be written." }))
          : err(written.error);
    }
    if (kept.ok) await evict(admitted, name, capBytes, now).catch(() => {});
    return kept;
  } catch (cause: unknown) {
    return err({
      reason: `The retained-Evidence cache could not be used: ${errorMessage(cause)}`,
    });
  }
};

export const renewRetainedEvidence = async (
  path: string,
  retention: CliEvidenceRetention | undefined,
  now = Date.now(),
): Promise<void> => {
  if (retention === undefined || !RETAINED_NAME.test(basename(path))) return;
  const [parent, cache] = await Promise.all([
    realpath(dirname(resolve(path))).catch(() => undefined),
    realpath(retention.directory).catch(() => undefined),
  ]);
  if (parent === undefined || parent !== cache) return;
  await verifyAndRenewRetainedFile(
    join(parent, basename(path)),
    basename(path, ".json"),
    retention.capBytes,
    now,
  ).catch(() => {});
};
