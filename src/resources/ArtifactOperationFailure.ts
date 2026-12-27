import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import { isFormatTargetFailureKind } from "../domain/targetFailure.js";
import {
  projectZstandardFrameAllowance,
  ZstandardFrameAllowanceError,
} from "../domain/compression/zstandardFrameAllowance.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisTargetFailureError } from "../domain/analysisErrorCore.js";
import { artifactReaderParameterLimit } from "../domain/artifactReaderLimits.js";
import { ArtifactOperationError } from "../domain/artifactOperationError.js";
import { InternalInvariantError } from "../domain/internalInvariant.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";
import {
  artifactFileCancellationCause,
  bindArtifactFileCleanup,
} from "./ArtifactFileOperation.js";

export const translateArtifactFailure = (
  operation: string,
  path: string,
  cause: unknown,
): AnalysisError => {
  if (cause instanceof InternalInvariantError) throw cause;
  if (cause instanceof ZstandardFrameAllowanceError)
    return projectZstandardFrameAllowance(operation, cause);
  if (cause instanceof ArtifactReaderFailure) {
    const target = artifactReaderTargetFailure(operation, path, cause);
    const error = target ?? translateArtifactOperationFailure(operation, cause);
    if (target !== undefined) bindArtifactFileCleanup(cause, target);
    for (const secondary of cause.secondaryFailures ?? [])
      error.retainSecondaryFailure(
        translateArtifactFailure(operation, path, secondary),
      );
    return error;
  }
  if (cause instanceof AnalysisError) return cause;
  return new ArtifactOperationError(operation, "io", undefined, undefined, {
    cause,
  });
};

export const translateArtifactOperationFailure = (
  operation: string,
  cause: ArtifactReaderFailure,
): ArtifactOperationError => {
  const reason = artifactOperationReason(cause);
  const error = new ArtifactOperationError(
    operation,
    reason,
    cause.details,
    cause.message,
    {
      ...(cause.userMessage === undefined
        ? {}
        : { userMessage: cause.userMessage }),
      cause:
        cause.reason === "cancelled"
          ? artifactFileCancellationCause(cause)
          : cause,
      ...(cause.cleanup === undefined ? {} : { cleanup: cause.cleanup }),
      ...(cause.partialObservation === undefined
        ? {}
        : { partialObservation: cause.partialObservation }),
      ...(cause.admission === undefined ? {} : { admission: cause.admission }),
      ...(cause.boundary === undefined ? {} : { boundary: cause.boundary }),
      ...(cause.readerLimit === undefined
        ? {}
        : { readerLimit: cause.readerLimit }),
      ...(cause.parserLimit === undefined
        ? {}
        : { parserLimit: cause.parserLimit }),
      ...(cause.fixedAllowance === undefined
        ? {}
        : { fixedAllowance: cause.fixedAllowance }),
      ...(cause.integrityCheck === undefined
        ? {}
        : { integrityCheck: cause.integrityCheck }),
    },
  );
  if (cause.admission !== undefined)
    error.bindLimit({
      ...analysisSettingLimit(
        cause.admission.kind === "asar-header"
          ? "asar.max_header_bytes"
          : "asar.max_listing_bytes",
        cause.admission.maximumBytes,
        cause.admission.source,
      ),
      ...(cause.admission.requiredBytes === undefined
        ? {}
        : { required_value: cause.admission.requiredBytes }),
    });
  else if (cause.readerLimit !== undefined) {
    const limit = artifactReaderParameterLimit(cause.readerLimit);
    if (limit !== undefined) error.bindLimit(limit);
  }
  bindArtifactFileCleanup(cause, error);
  return error;
};

export const artifactReaderTargetFailure = (
  operation: string,
  path: string,
  cause: unknown,
): AnalysisTargetFailureError | undefined =>
  cause instanceof ArtifactReaderFailure && cause.parseFailure !== undefined
    ? new AnalysisTargetFailureError(operation, path, cause.parseFailure, {
        cause,
        ...(cause.cleanup === undefined ? {} : { cleanup: cause.cleanup }),
        ...(cause.partialObservation === undefined
          ? {}
          : { partialObservation: cause.partialObservation }),
      })
    : undefined;

export const artifactOperationReason = (
  cause: ArtifactReaderFailure,
): ArtifactOperationError["reason"] => {
  const { reason } = cause;
  if (isFormatTargetFailureKind(reason))
    throw new InternalInvariantError(
      `Artifact reader raised ${reason} without its format facts`,
      { cause },
    );
  return reason;
};
