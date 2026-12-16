import { reportedSystemCode } from "../kernel/reportedSystemCode.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  link,
  lstat,
  mkdtemp,
  open,
  realpath,
  rename,
  stat,
  type FileHandle,
} from "node:fs/promises";
import type { Stats } from "node:fs";
import { basename, dirname, resolve } from "node:path";

import {
  EvidenceFileError,
  type PublishedEvidenceFile,
  type EvidencePublicationRecovery,
  type EvidenceFileErrorOptions,
  type HardlinkPublicationRecovery,
} from "../domain/evidenceErrors.js";
import {
  AnalysisCancelledError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import type { ArtifactResourceScope } from "./ArtifactResourceScope.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";
import { bindArtifactFileCleanup } from "./ArtifactFileOperation.js";
import {
  type AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
} from "./AnalysisCleanupLease.js";
import { settleChangeTimeBaseline } from "../filesystem/ChangeTimeBaseline.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { OwnedStagedOutput } from "../filesystem/OwnedStagedOutput.js";
import { publicationPathMatchesSelection } from "../filesystem/PublicationFileSelection.js";
import {
  RegularFileChangedError,
  sameRegularFileState,
} from "../filesystem/RegularFile.js";
import { StagedOutputError } from "../filesystem/StagedOutputError.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";

/** Request control and its owning operation for an interruptible atomic write. */
export interface TextWriteCancellation {
  readonly signal: AbortSignal;
  readonly operation: string;
}

/**
 * Whether an existing destination may be replaced. `exceptOpenTarget` allows
 * replacement except of the open analysis target's files, compared by device
 * and inode so another spelling of the same file is still refused.
 */
export type TextFileOverwrite =
  | boolean
  | { readonly exceptOpenTarget: readonly string[] };

type TextWriteResult<Failure = EvidenceFileError | AnalysisCancelledError> =
  Result<{ readonly path: string; readonly bytes: number }, Failure>;

/** Atomically write text to the caller-supplied path. */
export const writeTextFile = async (
  encoded: string,
  path: string,
  overwrite: TextFileOverwrite,
  resources: ArtifactResourceScope,
  recovery?: EvidencePublicationRecovery,
): Promise<TextWriteResult<EvidenceFileError>> =>
  writeTextParts([encoded], path, overwrite, resources, undefined, recovery);

/** Publish streamed text atomically unless cancellation wins before publication. */
export function writeTextParts(
  parts: Iterable<string>,
  path: string,
  overwrite: TextFileOverwrite,
  resources: ArtifactResourceScope,
  cancellation?: undefined,
  recovery?: EvidencePublicationRecovery,
): Promise<TextWriteResult<EvidenceFileError>>;
export function writeTextParts(
  parts: Iterable<string>,
  path: string,
  overwrite: TextFileOverwrite,
  resources: ArtifactResourceScope,
  cancellation: TextWriteCancellation | undefined,
  recovery?: EvidencePublicationRecovery,
): Promise<TextWriteResult>;
export function writeTextParts(
  parts: Iterable<string>,
  path: string,
  overwrite: TextFileOverwrite,
  resources: ArtifactResourceScope,
  cancellation?: TextWriteCancellation,
  recovery?: EvidencePublicationRecovery,
): Promise<TextWriteResult> {
  return resources
    .run(() =>
      writeTextPartsOwned(
        parts,
        path,
        overwrite,
        resources,
        cancellation,
        recovery,
      ),
    )
    .catch((cause: unknown) => {
      const cleanup =
        cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined
          ? cause.cleanup
          : undefined;
      const error = new EvidenceFileError("write", "io", {
        cause,
        path: absoluteCallerPath(path),
        ...(cleanup === undefined ? {} : { cleanup }),
      });
      // A failed admission retry names its exact retained leases.
      bindArtifactFileCleanup(cause, error);
      return err(error);
    });
}

const writeTextPartsOwned = async (
  parts: Iterable<string>,
  path: string,
  overwrite: TextFileOverwrite,
  resources: ArtifactResourceScope,
  cancellation?: TextWriteCancellation,
  recovery?: EvidencePublicationRecovery,
): Promise<TextWriteResult> => {
  const requestedPath = absoluteCallerPath(path);
  try {
    assertWriteActive(cancellation);
    if (HOST_PLATFORM.platform !== "win32" && requestedPath.endsWith("/"))
      return err(
        new EvidenceFileError("write", "not-file", { path: requestedPath }),
      );
    const selectedParent = dirname(requestedPath);
    // Native lookup must accept the parent before realpath can collapse it.
    // On macOS realpath(file/..) succeeds even though that traversal is ENOTDIR.
    if (!(await stat(selectedParent)).isDirectory())
      return err(
        new EvidenceFileError("write", "missing", { path: requestedPath }),
      );
    const canonicalParent = await realpath(selectedParent);
    const destination = resolve(canonicalParent, basename(requestedPath));
    const existing = await readDestination(destination);
    if (existing !== undefined) {
      if (!existing.isFile() || existing.isSymbolicLink())
        return err(
          new EvidenceFileError("write", "not-file", { path: requestedPath }),
        );
      if (!overwrite)
        return err(
          new EvidenceFileError("write", "exists", { path: requestedPath }),
        );
      if (
        typeof overwrite === "object" &&
        (await isAnyOf(existing, overwrite.exceptOpenTarget))
      )
        return err(
          new EvidenceFileError("write", "exists", {
            path: requestedPath,
            userMessage: `${requestedPath} is the open analysis target; choose another destination.`,
          }),
        );
    }
    const selected =
      existing === undefined
        ? undefined
        : await settleWriteDestination(destination, existing, cancellation);
    assertWriteActive(cancellation);
    const bytes = await publishFile(
      destination,
      parts,
      overwrite !== false,
      selected,
      resources,
      cancellation,
    );
    return ok({ path: requestedPath, bytes });
  } catch (cause: unknown) {
    if (cause instanceof StagedOutputCleanupFailure) {
      const cleanup = {
        reason: failureMessage(cause.cleanupCause),
        resources: [cause.owner.directory],
      };
      if (cause.outcome.ok)
        return stagedCleanupFailure(
          new EvidenceFileError("write", "io", {
            cause,
            path: requestedPath,
            cleanup,
            published: { ...cause.outcome.value, path: requestedPath },
            ...stagedOutputDiagnostics(cause.cleanupCause),
          }),
          cause.lease,
        );
      if (cause.outcome.error instanceof AnalysisCancelledError)
        return stagedCleanupFailure(
          cancelledBy(
            cause.outcome.error.operation,
            carriedReason(cause.outcome.error.cause),
            { cleanupPrimary: cause.outcome.error, cleanup },
          ),
          cause.lease,
        );
      return stagedCleanupFailure(
        writeFailure(
          cause.outcome.error,
          {
            cause,
            path: requestedPath,
            cleanup,
            ...stagedOutputDiagnostics(
              !cause.outcome.ok &&
                cause.outcome.error instanceof StagedOutputError
                ? cause.outcome.error
                : cause.cleanupCause,
            ),
          },
          recovery,
        ),
        cause.lease,
      );
    }
    if (
      cancellation?.signal.aborted === true &&
      cause instanceof AnalysisCancelledError &&
      cause.operation === cancellation.operation
    )
      return err(cause);
    if (!overwrite && reportedSystemCode(cause) === "EEXIST")
      return err(
        new EvidenceFileError("write", "exists", {
          cause,
          path: requestedPath,
        }),
      );
    return err(
      writeFailure(
        cause,
        {
          cause,
          path: requestedPath,
          ...stagedOutputDiagnostics(cause),
        },
        recovery,
      ),
    );
  }
};

type ClassifiedWriteFailure =
  | {
      readonly reason: "hardlink-publication-refused";
      readonly systemCode: EvidenceFileError["systemCode"];
      readonly recovery: HardlinkPublicationRecovery;
    }
  | {
      readonly reason: Exclude<
        EvidenceFileError["reason"],
        "hardlink-publication-refused"
      >;
      readonly systemCode?: EvidenceFileError["systemCode"];
    };

/** Recognize only host codes that establish a publication resource refusal. */
const classifyWriteFailure = (
  cause: unknown,
  overwrite?: EvidencePublicationRecovery,
): ClassifiedWriteFailure => {
  if (cause instanceof HardlinkPublicationFailure) {
    const canOverwrite =
      cause.systemCode !== "EXDEV" && overwrite !== undefined;
    const destination =
      cause.systemCode === "EXDEV"
        ? "Choose a destination where staging and publication use the same filesystem."
        : "Choose another destination that permits hard-link publication.";
    return {
      reason: "hardlink-publication-refused",
      systemCode: cause.systemCode,
      recovery: {
        retry: "change_first",
        remediationAction:
          destination +
          (canOverwrite
            ? " If replacing an existing file is intended, retry with the overwrite option enabled."
            : ""),
        ...(canOverwrite
          ? {
              related: {
                parameters: ["overwrite"],
                operations: [overwrite.operation],
              },
            }
          : {}),
      },
    };
  }
  if (cause instanceof RegularFileChangedError)
    return { reason: "destination-changed" };
  const code = reportedSystemCode(cause);
  return code === "EFBIG" || code === "ENOSPC" || code === "EDQUOT"
    ? { reason: "storage-limit", systemCode: code }
    : { reason: fileAccessFailureReason(cause) };
};

/** Keep the classification owner's required facts in both write-error paths. */
const writeFailure = (
  cause: unknown,
  context: EvidenceFileErrorOptions,
  overwrite?: EvidencePublicationRecovery,
): EvidenceFileError => {
  const failure = classifyWriteFailure(cause, overwrite);
  const options = {
    ...context,
    ...(failure.systemCode === undefined
      ? {}
      : { systemCode: failure.systemCode }),
  };
  return failure.reason === "hardlink-publication-refused"
    ? new EvidenceFileError("write", failure.reason, {
        ...options,
        recovery: failure.recovery,
      })
    : new EvidenceFileError("write", failure.reason, options);
};

/** The retained staging lease clears this error only when a retry confirms release. */
const stagedCleanupFailure = <
  Failure extends EvidenceFileError | AnalysisCancelledError,
>(
  error: Failure,
  lease: AnalysisCleanupLease,
): Result<never, Failure> => {
  new AnalysisCleanupLeaseGroup(error, [lease]);
  return err(error);
};

/** A missing path or parent is a selection error, not a permission failure; JSON reads classify with it too. */
export const fileAccessFailureReason = (
  cause: unknown,
): "missing" | "io" | "path-limit" | "symlink-traversal" => {
  const code = reportedSystemCode(cause);
  if (code === "ENAMETOOLONG") return "path-limit";
  if (code === "ELOOP") return "symlink-traversal";
  return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "io";
};

/** Whether `file` is the same file as one of `paths`; unreadable paths match nothing. */
const isAnyOf = async (
  file: Stats,
  paths: readonly string[],
): Promise<boolean> => {
  for (const path of paths) {
    const other = await stat(path).catch(() => undefined);
    if (other !== undefined && other.dev === file.dev && other.ino === file.ino)
      return true;
  }
  return false;
};

const readDestination = async (path: string): Promise<Stats | undefined> =>
  lstat(path).catch((cause: unknown) => {
    if (reportedSystemCode(cause) === "ENOENT") return undefined;
    throw cause;
  });

const settleWriteDestination = (
  path: string,
  selected: Stats,
  cancellation?: TextWriteCancellation,
): Promise<Stats> => {
  let firstObservation: Stats | undefined = selected;
  return settleChangeTimeBaseline(
    async () => {
      if (firstObservation !== undefined) {
        const observed = firstObservation;
        firstObservation = undefined;
        return observed;
      }
      const observed = await readDestination(path);
      // Only ChangeTime can settle after selection. Never adopt a new identity
      // or changed content metadata as the baseline for an overwrite.
      if (
        observed === undefined ||
        !sameRegularFileState(
          { ...selected, ctimeMs: observed.ctimeMs },
          observed,
        )
      )
        throw new RegularFileChangedError(path);
      return observed;
    },
    cancellation === undefined
      ? undefined
      : {
          signal: cancellation.signal,
          cancellationError: () =>
            cancelledBy(cancellation.operation, cancellation.signal),
        },
  );
};

const publishFile = async (
  destination: string,
  parts: Iterable<string>,
  overwrite: boolean,
  existing: Stats | undefined,
  resources: ArtifactResourceScope,
  cancellation?: TextWriteCancellation,
): Promise<number> => {
  const { owner, staged, file } = await acquireStagedFile(
    dirname(destination),
    resources,
    cancellation,
  );
  let outcome: Result<PublishedEvidenceFile, unknown>;
  try {
    let written: Result<number, unknown>;
    try {
      const bytes = await writeStagedParts(file, parts, cancellation);
      assertWriteActive(cancellation);
      await file.sync();
      written = ok(bytes);
    } catch (cause: unknown) {
      written = err(cause);
    }
    try {
      await owner.closeFile();
    } catch (cause: unknown) {
      if (written.ok) written = err(cause);
    }
    if (!written.ok) throw written.error;
    // Once submitted, atomic publication can win a later cancellation race.
    assertWriteActive(cancellation);
    await owner.assertReadyForPublication(staged);
    assertWriteActive(cancellation);
    if (overwrite) {
      const matches = await publicationPathMatchesSelection(
        destination,
        existing,
      );
      assertWriteActive(cancellation);
      if (!matches) throw new RegularFileChangedError(destination);
      await rename(staged, destination);
      owner.recordPublishedRename();
    }
    // A hard link publishes complete bytes atomically and cannot replace an existing name.
    else {
      try {
        await link(staged, destination);
      } catch (cause: unknown) {
        const code = reportedSystemCode(cause);
        if (
          code === "EPERM" ||
          code === "ENOTSUP" ||
          code === "EOPNOTSUPP" ||
          code === "ENOSYS" ||
          code === "EXDEV"
        )
          throw new HardlinkPublicationFailure(code, cause);
        throw cause;
      }
    }
    outcome = ok({ path: destination, bytes: written.value });
  } catch (cause: unknown) {
    outcome = err(cause);
  }

  // One cleanup phase owns both the open descriptor (if any) and its staging directory.
  const released = await resources.release({
    kind: "staged-output",
    resource: owner.directory,
    output: owner,
  });
  if (released.kind === "failed")
    throw new StagedOutputCleanupFailure(
      outcome,
      released.cause,
      owner,
      released.lease,
    );
  if (!outcome.ok) throw outcome.error;
  return outcome.value.bytes;
};

/** Keep staging on the destination filesystem without imposing a shorter path ceiling. */
const acquireStagedFile = async (
  destinationParent: string,
  resources: ArtifactResourceScope,
  cancellation?: TextWriteCancellation,
): Promise<{
  readonly owner: OwnedStagedOutput;
  readonly staged: string;
  readonly file: FileHandle;
}> => {
  const destinationDevice = (await lstat(destinationParent)).dev;
  let parent = destinationParent;
  for (;;) {
    assertWriteActive(cancellation);
    let failure: unknown;
    let directory: string | undefined;
    try {
      directory = await mkdtemp(resolve(parent, ".rea-write-"));
    } catch (cause: unknown) {
      if (reportedSystemCode(cause) !== "ENAMETOOLONG") throw cause;
      failure = cause;
    }
    if (directory !== undefined) {
      const owner = await OwnedStagedOutput.create(directory);
      const staged = resolve(directory, "content");
      try {
        const file = await open(staged, "wx", 0o600);
        owner.setFile(new OwnedFileHandle(file));
        return { owner, staged, file };
      } catch (cause: unknown) {
        const released = await resources.release({
          kind: "staged-output",
          resource: owner.directory,
          output: owner,
        });
        if (released.kind === "failed")
          throw new StagedOutputCleanupFailure(
            err(cause),
            released.cause,
            owner,
            released.lease,
          );
        if (reportedSystemCode(cause) !== "ENAMETOOLONG") throw cause;
        failure = cause;
      }
    }
    const ancestor = dirname(parent);
    if (ancestor === parent) throw failure;
    const metadata = await lstat(ancestor);
    if (metadata.dev !== destinationDevice) throw failure;
    parent = ancestor;
  }
};

/** The same errno at staging or write time does not identify this publication failure. */
class HardlinkPublicationFailure extends Error {
  constructor(
    readonly systemCode:
      | "EPERM"
      | "ENOTSUP"
      | "EOPNOTSUPP"
      | "ENOSYS"
      | "EXDEV",
    cause: unknown,
  ) {
    super("Atomic hard-link publication was refused", { cause });
  }
}

class StagedOutputCleanupFailure extends Error {
  constructor(
    readonly outcome: Result<PublishedEvidenceFile, unknown>,
    readonly cleanupCause: unknown,
    readonly owner: OwnedStagedOutput,
    readonly lease: AnalysisCleanupLease,
  ) {
    super("Staged output cleanup failed", {
      cause: outcome.ok ? cleanupCause : outcome.error,
    });
  }
}

const stagedOutputDiagnostics = (
  cause: unknown,
): {
  readonly diagnostics?: Readonly<Record<string, string | number>>;
} => {
  if (!(cause instanceof StagedOutputError)) return {};
  return { diagnostics: { code: cause.code, ...cause.detail } };
};

const failureMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message || cause.name : String(cause);

const writeStagedParts = async (
  file: FileHandle,
  parts: Iterable<string>,
  cancellation?: TextWriteCancellation,
): Promise<number> => {
  assertWriteActive(cancellation);
  const iterator = parts[Symbol.iterator]();
  let exhausted = false;
  let bytes = 0;
  try {
    for (;;) {
      assertWriteActive(cancellation);
      const part = iterator.next();
      if (part.done) exhausted = true;
      assertWriteActive(cancellation);
      if (part.done) return bytes;
      const encoded = Buffer.from(part.value, "utf8");
      await file.writeFile(encoded);
      bytes += encoded.byteLength;
    }
  } finally {
    if (!exhausted) iterator.return?.();
  }
};

const assertWriteActive = (cancellation?: TextWriteCancellation): void => {
  if (cancellation?.signal.aborted === true)
    throw cancelledBy(cancellation.operation, cancellation.signal);
};
