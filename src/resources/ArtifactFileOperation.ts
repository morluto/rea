import type { FileHandle } from "node:fs/promises";
import { scheduler } from "node:timers/promises";
import {
  RegularFileOperationCancelled,
  type StableRegularFileDescriptor,
} from "../filesystem/RegularFile.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import {
  withOwnedFileHandle,
  withOwnedRegularFile,
  RegularFileCancelled,
  RegularFileCleanupFailure,
} from "../filesystem/OwnedRegularFile.js";
import {
  ArtifactReaderFailure,
  artifactPrimaryCleanupLeases,
} from "./ArtifactReader.js";
import type {
  ArtifactResourceOwner,
  ArtifactResourceScope,
} from "./ArtifactResourceScope.js";
import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
} from "./AnalysisCleanupLease.js";
import type {
  AnalysisCleanupObservation,
  AnalysisError,
} from "../domain/analysisErrorBase.js";
import type { ArtifactLimitBoundary } from "../domain/artifactOperationError.js";
import { ParseFailureError, type LimitRef } from "../domain/parseFailure.js";
import { errorMessage } from "../kernel/errorMessage.js";

export class ArtifactFileCleanupFailure<
  Value = unknown,
> extends ArtifactReaderFailure {
  override readonly cleanupLeases: readonly AnalysisCleanupLease[] | undefined;
  readonly fileCleanupFailure: RegularFileCleanupFailure<Value>;
  constructor(
    fileCleanupFailure: RegularFileCleanupFailure<Value>,
    readonly cleanupLease: AnalysisCleanupLease,
  ) {
    const outcome = fileCleanupFailure.outcome;
    if (
      fileCleanupFailure.operationFailure === undefined &&
      outcome.kind === "failed" &&
      outcome.cause instanceof RegularFileOperationCancelled
    )
      fileCleanupFailure = new RegularFileCleanupFailure({
        ...fileCleanupFailure,
        outcome: {
          kind: "failed",
          cause: artifactOperationCause(outcome.cause),
        },
      });
    const completionCancellation = fileCleanupFailure.completionCancellation;
    const primary =
      fileCleanupFailure.outcome.kind === "failed"
        ? fileCleanupFailure.outcome.cause
        : completionCancellation === undefined
          ? fileCleanupFailure.cleanupCause
          : new ArtifactReaderFailure(
              "cancelled",
              "Artifact read cancelled during close",
              {
                cause: completionCancellation.reason,
              },
            );
    const projected = ArtifactReaderFailure.withCleanup(
      fileCleanupFailure.operationFailure !== undefined &&
        fileCleanupFailure.outcome.kind === "failed" &&
        Object.is(primary, fileCleanupFailure.operationFailure.operationCause)
        ? new ArtifactReaderFailure("io", errorMessage(primary), {
            cause: primary,
          })
        : primary,
      ArtifactReaderFailure.cleanupObservation(
        fileCleanupFailure.cleanupCause,
        fileCleanupFailure.path,
      ),
    );
    super(
      projected.reason,
      projected.message,
      {
        cause: fileCleanupFailure,
        cleanup: projected.cleanup,
        partialObservation: projected.partialObservation,
        cancellation: projected.cancellation,
        ...projected.primaryFacts(),
      },
      projected.details,
    );
    this.fileCleanupFailure = fileCleanupFailure;
    const inherited =
      fileCleanupFailure.operationFailure === undefined &&
      fileCleanupFailure.outcome.kind === "failed"
        ? artifactPrimaryCleanupLeases(fileCleanupFailure.outcome.cause)
        : [];
    this.cleanupLeases =
      inherited === undefined
        ? undefined
        : [...new Set([cleanupLease, ...inherited])];
  }
}

export class ArtifactFileFailureGroup extends ArtifactReaderFailure {
  constructor(
    readonly primary: unknown,
    readonly siblingCleanup: AnalysisCleanupObservation,
    leases: readonly AnalysisCleanupLease[] | undefined,
  ) {
    const report = ArtifactReaderFailure.withCleanup(
      primary,
      siblingCleanup,
      undefined,
      leases,
    );
    super(
      report.reason,
      report.message,
      {
        ...report.primaryFacts(),
        cause: primary,
        cleanup: report.cleanup,
        cleanupLeases: report.cleanupLeases,
        partialObservation: report.partialObservation,
        cancellation: report.cancellation,
      },
      report.details,
    );
  }
}

export type ArtifactSelectedPathErrno =
  | "ENOENT"
  | "ENOTDIR"
  | "ELOOP"
  | "ENAMETOOLONG";

export const artifactSelectedPathErrno = (
  cause: unknown,
): ArtifactSelectedPathErrno | undefined => {
  if (!(cause instanceof Error) || !("code" in cause)) return undefined;
  switch (String(cause.code)) {
    case "ENOENT":
      return "ENOENT";
    case "ENOTDIR":
      return "ENOTDIR";
    case "ELOOP":
      return "ELOOP";
    case "ENAMETOOLONG":
      return "ENAMETOOLONG";
    default:
      return undefined;
  }
};

export const mapArtifactFileFailure = (
  cause: unknown,
  classify: (cause: unknown) => unknown,
): unknown => {
  if (cause instanceof ArtifactFileFailureGroup) {
    const primary = mapArtifactFileFailure(cause.primary, classify);
    return Object.is(primary, cause.primary)
      ? cause
      : new ArtifactFileFailureGroup(
          primary,
          cause.siblingCleanup,
          cause.cleanupLeases,
        );
  }
  if (!(cause instanceof ArtifactFileCleanupFailure)) return classify(cause);
  const physical = cause.fileCleanupFailure;
  if (physical.outcome.kind !== "failed") return cause;
  const primary =
    physical.operationFailure === undefined &&
    physical.outcome.cause instanceof ArtifactFileCleanupFailure
      ? mapArtifactFileFailure(physical.outcome.cause, classify)
      : classify(physical.outcome.cause);
  if (Object.is(primary, physical.outcome.cause)) return cause;
  return new ArtifactFileCleanupFailure(
    new RegularFileCleanupFailure({
      ...physical,
      outcome: { kind: "failed", cause: primary },
    }),
    cause.cleanupLease,
  );
};

/**
 * Make a failure that `useFile` returned as part of its value (so the file
 * owner could verify a partial observation) primary again when finalization
 * then fails or is cancelled. The owner recorded the operation as completed,
 * so without this the close error or cancellation would replace the earlier
 * refusal and its recovery. Cleanup facts are kept.
 */
export const stagedArtifactFileFailure = (
  cause: unknown,
  failure: unknown,
): unknown => {
  if (cause instanceof ArtifactFileCancelled) return failure;
  if (!(cause instanceof ArtifactFileCleanupFailure)) return cause;
  const physical = cause.fileCleanupFailure;
  if (physical.outcome.kind !== "completed") return cause;
  return new ArtifactFileCleanupFailure(
    new RegularFileCleanupFailure({
      ...physical,
      outcome: { kind: "failed", cause: failure },
    }),
    cause.cleanupLease,
  );
};

export interface ArtifactFilePrimaryFacts {
  readonly cause: unknown;
  readonly origin: "opaque-operation" | "owned-or-classified";
}

export const artifactFilePrimaryFacts = (
  cause: unknown,
): ArtifactFilePrimaryFacts => {
  if (cause instanceof ArtifactFileFailureGroup)
    return artifactFilePrimaryFacts(cause.primary);
  while (cause instanceof ArtifactFileCleanupFailure) {
    const physical = cause.fileCleanupFailure;
    if (physical.outcome.kind !== "failed") break;
    cause = physical.outcome.cause;
    if (physical.operationFailure !== undefined)
      return {
        cause,
        origin: Object.is(cause, physical.operationFailure.operationCause)
          ? "opaque-operation"
          : "owned-or-classified",
      };
  }
  return { cause, origin: "owned-or-classified" };
};

export class ArtifactFileCancelled<
  Value = unknown,
> extends ArtifactReaderFailure {
  constructor(
    readonly fileCancellation: Pick<
      RegularFileCancelled<Value>,
      "reason" | "outcome"
    >,
  ) {
    super("cancelled", "Artifact read cancelled", {
      cause: fileCancellation.reason,
    });
  }
}

export const artifactFileCompletion = (
  cause: unknown,
):
  | {
      readonly kind: "completed";
      readonly value: unknown;
      readonly cancellation: { readonly reason: unknown } | undefined;
    }
  | undefined => {
  if (cause instanceof ArtifactFileCancelled)
    return {
      ...cause.fileCancellation.outcome,
      cancellation: { reason: cause.fileCancellation.reason },
    };
  if (
    cause instanceof ArtifactFileCleanupFailure &&
    cause.fileCleanupFailure.outcome.kind === "completed"
  )
    return {
      ...cause.fileCleanupFailure.outcome,
      cancellation: cause.fileCleanupFailure.completionCancellation,
    };
  return undefined;
};

export const bindArtifactFileCleanup = (
  cause: unknown,
  error: AnalysisError,
): void => {
  const leases =
    cause instanceof ArtifactReaderFailure ? cause.cleanupLeases : undefined;
  if (leases !== undefined) new AnalysisCleanupLeaseGroup(error, leases);
};

export const artifactFileCancellationCause = (
  cause: ArtifactReaderFailure,
): unknown => {
  return cause.cancellation === undefined
    ? cause.cause
    : cause.cancellation.reason;
};

export const assertArtifactReadActive = (
  signal: AbortSignal | undefined,
): void => {
  if (signal?.aborted)
    throw new ArtifactReaderFailure("cancelled", "Artifact read cancelled", {
      cause: signal.reason,
    });
};

export const yieldArtifactRead = async (
  signal: AbortSignal | undefined,
): Promise<void> => {
  await scheduler.yield();
  assertArtifactReadActive(signal);
};

export const artifactParseFailure = (
  cause: unknown,
  signal: AbortSignal | undefined,
  limitBoundary?: (limit: LimitRef) => ArtifactLimitBoundary | undefined,
): unknown => {
  if (signal?.aborted === true && Object.is(cause, signal.reason))
    return new ArtifactReaderFailure("cancelled", "Artifact read cancelled", {
      cause,
    });
  if (!(cause instanceof ParseFailureError)) return cause;
  const { failure } = cause;
  if (failure.kind === "limit") {
    const boundary = limitBoundary?.(failure.limit);
    return new ArtifactReaderFailure("limit", cause.message, {
      cause,
      parserLimit: failure.limit,
      ...(boundary === undefined ? {} : { boundary }),
    });
  }
  return new ArtifactReaderFailure(failure.kind, cause.message, {
    cause,
    parseFailure: failure,
  });
};

export const artifactReadCancelledBy = (
  cause: unknown,
  signal: AbortSignal | undefined,
): boolean =>
  signal?.aborted === true &&
  cause instanceof ArtifactReaderFailure &&
  cause.reason === "cancelled" &&
  cause.cleanup === undefined &&
  Object.is(cause.cancellation?.reason, signal.reason);

export const withArtifactRegularFile = async <Value>(
  path: string,
  resources: {
    retain(
      owner: Extract<ArtifactResourceOwner, { readonly kind: "lease" }>,
    ): void;
  },
  signal: AbortSignal | undefined,
  operation: (source: StableRegularFileDescriptor) => Promise<Value>,
  symlinks: "follow" | "reject" = "reject",
): Promise<Value> => {
  let cleanupLease: AnalysisCleanupLease | undefined;
  assertArtifactReadActive(signal);
  try {
    const value = await withOwnedRegularFile(
      path,
      {
        symlinks,
        ...(signal === undefined ? {} : { signal }),
        retainFailedClose: (owner) => {
          cleanupLease = new AnalysisCleanupLease(() => owner.close(), [path]);
          resources.retain({
            kind: "lease",
            resource: path,
            lease: cleanupLease,
          });
        },
      },
      async (source) => {
        assertArtifactReadActive(signal);
        return await operation(source);
      },
    );
    return value;
  } catch (cause: unknown) {
    if (
      cause instanceof RegularFileCleanupFailure &&
      cleanupLease !== undefined
    )
      throw new ArtifactFileCleanupFailure(cause, cleanupLease);
    if (cause instanceof RegularFileCancelled)
      throw new ArtifactFileCancelled(cause);
    throw artifactOperationCause(cause);
  }
};

export const withArtifactFileHandle = async <Value>(
  path: string,
  file: FileHandle | OwnedFileHandle,
  resources: ArtifactResourceScope | undefined,
  signal: AbortSignal | undefined,
  operation: (file: FileHandle) => Promise<Value>,
): Promise<Value> => {
  const owner: OwnedFileHandle & {
    readonly cleanupResources?: readonly string[];
  } = file instanceof OwnedFileHandle ? file : new OwnedFileHandle(file);
  const cleanupLease = AnalysisCleanupLease.forCloseOwner(owner, path);
  try {
    return await withOwnedFileHandle(
      path,
      owner,
      {
        ...(signal === undefined ? {} : { signal }),
        retainFailedClose: () =>
          resources?.retain({
            kind: "lease",
            resource: path,
            lease: cleanupLease,
          }),
      },
      operation,
    );
  } catch (cause: unknown) {
    if (cause instanceof RegularFileCleanupFailure)
      throw new ArtifactFileCleanupFailure(cause, cleanupLease);
    if (cause instanceof RegularFileCancelled)
      throw new ArtifactFileCancelled(cause);
    throw artifactOperationCause(cause);
  }
};

export const artifactOperationCause = (cause: unknown): unknown =>
  cause instanceof RegularFileOperationCancelled
    ? new ArtifactReaderFailure(
        "cancelled",
        "Artifact file operation cancelled",
        { cause: cause.reason },
      )
    : cause;
