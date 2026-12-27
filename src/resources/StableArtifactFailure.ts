import type { ArtifactResourceScope } from "./ArtifactResourceScope.js";
import type {
  AnalysisError,
  AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupFailure } from "../domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  ArtifactOperationError,
  integrityCheckMeansChanged,
} from "../domain/artifactOperationError.js";
import { classifyBusyTargetRead } from "../domain/binaryTargetFilesystemFailure.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";
import {
  artifactFileCancellationCause,
  bindArtifactFileCleanup,
  type ArtifactFilePrimaryFacts,
} from "./ArtifactFileOperation.js";
import {
  completedStableArtifactObservation,
  type CompletedStableArtifact,
} from "./StableArtifactObservation.js";
import {
  isSelectedRegularFileError,
  RejectedRegularFileSymlink,
} from "../filesystem/RegularFile.js";
import {
  AnalysisAccessDeniedError,
  AnalysisArtifactChangedError,
  AnalysisInputError,
  type AnalysisInputErrorOptions,
  AnalysisTargetFailureError,
  cancelledBy,
  carriedReason,
  fileSizeObservation,
  type AnalysisCancelledError,
  type CancelledOptions,
} from "../domain/analysisErrorCore.js";

export const readerIntegrityFailure = (
  operation: string,
  path: string,
  failure: ArtifactReaderFailure,
  options: AnalysisErrorOptions = {},
): AnalysisArtifactChangedError | ArtifactOperationError =>
  integrityCheckMeansChanged(failure.integrityCheck)
    ? new AnalysisArtifactChangedError(operation, path, failure.message, {
        cause: failure,
        ...options,
        integrityCheck: failure.integrityCheck,
      })
    : new ArtifactOperationError(
        operation,
        "integrity",
        failure.details,
        failure.message,
        {
          cause: failure,
          ...options,
          ...(failure.userMessage === undefined
            ? {}
            : { userMessage: failure.userMessage }),
          ...(failure.integrityCheck === undefined
            ? {}
            : { integrityCheck: failure.integrityCheck }),
        },
      );

export const artifactFileCancellationError = (
  operation: string,
  failure: ArtifactReaderFailure,
  options?: CancelledOptions,
): AnalysisCancelledError =>
  cancelledBy(
    operation,
    carriedReason(artifactFileCancellationCause(failure)),
    options,
  );

export const projectOwnedArtifactIdentityFailure = (
  facts: ArtifactFilePrimaryFacts,
  operation: string,
  path: string,
): AnalysisError | undefined => {
  const { cause, origin } = facts;
  if (
    origin !== "owned-or-classified" ||
    !(cause instanceof ArtifactReaderFailure)
  )
    return undefined;
  if (cause.reason === "integrity")
    return readerIntegrityFailure(operation, path, cause);
  if (cause.reason === "cancelled")
    return artifactFileCancellationError(operation, cause);
  return undefined;
};

export type RequestField = string | readonly (string | number)[];

export const projectOwnedArtifactInputFailure = (
  { cause, origin }: ArtifactFilePrimaryFacts,
  operation: string,
  path: string,
  field: RequestField = "path",
): AnalysisError | undefined => {
  if (
    origin !== "owned-or-classified" ||
    !(cause instanceof ArtifactReaderFailure)
  )
    return undefined;
  if (cause.parseFailure !== undefined)
    return new AnalysisTargetFailureError(operation, path, cause.parseFailure, {
      cause,
    });
  if (cause.reason === "path")
    return stableArtifactInputFailure(cause, operation, field);
  return undefined;
};

const requestFieldPath = (field: RequestField): (string | number)[] =>
  typeof field === "string" ? [field] : [...field];

export const projectSelectedArtifactFileFailure = (
  cause: unknown,
  operation: string,
  path: string,
  description: string,
  field: RequestField = "path",
  options: AnalysisErrorOptions = {},
): AnalysisError | undefined => {
  const busy = classifyBusyTargetRead(path, cause, options);
  if (busy !== undefined) return busy;
  if (!(cause instanceof Error) || !("code" in cause)) return undefined;
  if (cause.code === "EACCES" || cause.code === "EPERM")
    return new AnalysisAccessDeniedError(operation, path, cause.code, {
      ...options,
      cause,
    });
  if (isSelectedRegularFileError(cause)) {
    const message =
      cause instanceof RejectedRegularFileSymlink
        ? cause.message
        : `Selected ${description} could not be read (${String(cause.code)}): ${path}.`;
    return new AnalysisInputError(
      operation,
      {
        ...options,
        cause,
        userMessage: message,
        remediationAction:
          cause instanceof RejectedRegularFileSymlink &&
          cause.resolvedPath !== undefined
            ? regularFileSymlinkRecovery(cause.resolvedPath)
            : `Select an existing, readable regular file as ${requestFieldPath(field).join(".")}, then retry.`,
        conformsToInputContract: true,
      },
      [
        {
          path: requestFieldPath(field),
          reason: "invalid_value",
          message,
        },
      ],
    );
  }
  return undefined;
};

export const selectedFileRequirement = (
  cause: ArtifactReaderFailure,
): { readonly required_value?: number } => {
  const observed = fileSizeObservation(cause.observedBytes).observed_file_bytes;
  return observed === undefined ? {} : { required_value: observed };
};

export const regularFileSymlinkRecovery = (resolvedPath: string): string =>
  `Retry with the resolved regular file path ${resolvedPath}. The selected symlink is not admitted; the retry will validate the target again.`;

export const stableArtifactInputOptions = (
  cause: unknown,
  options: AnalysisErrorOptions = {},
): AnalysisInputErrorOptions =>
  cause instanceof ArtifactReaderFailure &&
  cause.reason === "path" &&
  cause.resolvedPath !== undefined
    ? {
        ...options,
        cause,
        conformsToInputContract: true,
        userMessage: cause.message,
        remediationAction: regularFileSymlinkRecovery(cause.resolvedPath),
      }
    : { ...options, cause };

export const stableArtifactInputFailure = (
  cause: ArtifactReaderFailure,
  operation: string,
  field: RequestField = "path",
  options: AnalysisErrorOptions = {},
): AnalysisInputError =>
  new AnalysisInputError(
    operation,
    stableArtifactInputOptions(cause, options),
    [
      {
        path: requestFieldPath(field),
        reason: "invalid_format",
        message: cause.message,
      },
    ],
  );

const artifactCleanupFailure = (
  cause: ArtifactReaderFailure,
  providerId: string,
  operation: string,
): ProviderCleanupError | undefined => {
  if (cause.cleanup === undefined) return undefined;
  return new ProviderCleanupError(
    providerId,
    cause.cleanup.resources,
    { reason: cause.cleanup.reason },
    { cause, operation },
  );
};

export const artifactFileCleanupError = (
  cause: unknown,
  providerId: string,
  operation: string,
): ProviderCleanupError | undefined => {
  if (!(cause instanceof ArtifactReaderFailure)) return undefined;
  const error = artifactCleanupFailure(cause, providerId, operation);
  if (error !== undefined) bindArtifactFileCleanup(cause, error);
  return error;
};

export const closeArtifactScope = async (
  resources: ArtifactResourceScope,
  provider: { readonly id: string },
  operation: string,
): Promise<void> => {
  try {
    await resources.close();
  } catch (cause: unknown) {
    throw artifactFileCleanupError(cause, provider.id, operation) ?? cause;
  }
};

export const withArtifactCleanupFailure = (
  cause: ArtifactReaderFailure,
  primary: AnalysisError,
  providerId: string,
  operation: string,
): AnalysisError => {
  const cleanup = artifactCleanupFailure(cause, providerId, operation);
  if (cleanup === undefined) return primary;
  const error = analysisErrorWithCleanupFailure(primary, cleanup, operation);
  bindArtifactFileCleanup(cause, error);
  return error;
};

export const projectStableArtifactFailure = (
  cause: unknown,
  primary: AnalysisError,
  path: string,
  providerId: string,
  operation: string,
  snapshot?: CompletedStableArtifact,
): AnalysisError => {
  const observation = completedStableArtifactObservation(cause, path, snapshot);
  if (observation !== undefined) primary.retainPartialObservation(observation);
  if (!(cause instanceof ArtifactReaderFailure)) return primary;
  return withArtifactCleanupFailure(cause, primary, providerId, operation);
};
