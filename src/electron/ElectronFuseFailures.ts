import {
  parseFailureAnalysisError,
  parseLimitConstraint,
} from "../domain/parseFailureAnalysisError.js";
import { ELECTRON_FUSE_PROVIDER_IDENTITY } from "./ElectronFuseProviderIdentity.js";
import {
  artifactFileCleanupError,
  ArtifactReaderFailure,
  ArtifactFileCleanupFailure,
  artifactFileCompletion,
  artifactFileCancellationError,
  projectSelectedArtifactFileFailure,
} from "../resources/index.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { regularFileCancellation } from "../filesystem/OwnedRegularFile.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisArtifactChangedError,
  AnalysisInputError,
  AnalysisOutputError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { electronFuseBudgetLimit } from "../domain/electron/electronFuses.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ZodError } from "zod";
import {
  RegularFileChangedError,
  NonRegularFileReadError,
} from "../filesystem/RegularFile.js";
import { ElectronFusePathFailure } from "./ElectronFusePath.js";
import { ElectronFuseResourceFailure } from "./ElectronFuseReader.js";
import { errorMessage } from "../kernel/errorMessage.js";

const OPERATION = "inspect_electron_fuses";

export const electronFuseFailure = (
  cause: unknown,
  path: string,
  operation = OPERATION,
  field = "path",
): AnalysisError => {
  const selection = (
    reason: "invalid_value" | "invalid_format",
    message: string,
    selectionCause: Error,
  ) =>
    new AnalysisInputError(
      operation,
      {
        cause: selectionCause,
        conformsToInputContract: true,
        userMessage: message,
        remediationAction: `Select an Electron executable, an Electron .app bundle, or the Electron Framework binary inside one as ${field}, then retry.`,
      },
      [{ path: [field], reason, message }],
    );
  if (cause instanceof AnalysisError) return cause;
  const cleanup = artifactFileCleanupError(
    cause,
    ELECTRON_FUSE_PROVIDER_IDENTITY.id,
    operation,
  );
  if (cleanup !== undefined) {
    if (cause instanceof ArtifactFileCleanupFailure) {
      const outcome = cause.fileCleanupFailure.outcome;
      const cancellation = artifactFileCompletion(cause)?.cancellation;
      const primary =
        outcome.kind === "failed"
          ? electronFuseFailure(outcome.cause, path, operation, field)
          : cancellation === undefined
            ? undefined
            : cancelledBy(operation, carriedReason(cancellation.reason));
      if (primary !== undefined)
        return analysisErrorWithCleanupDependencies(
          primary,
          cleanup,
          operation,
        );
    }
    return cleanup;
  }
  if (cause instanceof ArtifactReaderFailure && cause.reason === "cancelled")
    return artifactFileCancellationError(operation, cause);
  const cancellation = regularFileCancellation(cause);
  if (cancellation !== undefined)
    return cancelledBy(operation, carriedReason(cancellation.reason));
  if (cause instanceof ElectronFusePathFailure)
    return selection(cause.reason, cause.message, cause);
  if (cause instanceof ElectronFuseResourceFailure) {
    const { name, maximum, required } = cause.limit;
    const fileSize = name === "maximum_input_bytes";
    const requiredBytes =
      typeof required === "bigint"
        ? required <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(required)
          : undefined
        : typeof required === "number" && Number.isSafeInteger(required)
          ? required
          : undefined;
    const limit = fileSize
      ? electronFuseBudgetLimit("max_file_bytes", maximum, requiredBytes)
      : name === "maximum_fuses"
        ? electronFuseBudgetLimit("max_fuses", maximum)
        : electronFuseBudgetLimit("max_sentinels_per_slice", maximum);
    return parseLimitConstraint(
      operation,
      fileSize ? "file-size" : "capacity",
      cause,
      {
        legacyMaximumKey: name,
        limit,
        retryable: false,
      },
    );
  }
  const formatFailure = parseFailureAnalysisError(operation, path, cause);
  if (formatFailure !== undefined) return formatFailure;
  if (cause instanceof RegularFileChangedError)
    return new AnalysisArtifactChangedError(operation, path, cause.message, {
      cause,
    });
  if (cause instanceof NonRegularFileReadError)
    return selection("invalid_format", cause.message, cause);
  if (cause instanceof ZodError)
    return new AnalysisOutputError(
      operation,
      "Electron fuse reader produced a report outside its schema.",
      { cause },
    );
  const selected = projectSelectedArtifactFileFailure(
    cause,
    operation,
    path,
    "artifact",
    field,
  );
  if (selected !== undefined) return selected;
  return new ProviderAdapterError(
    ELECTRON_FUSE_PROVIDER_IDENTITY.id,
    operation,
    {
      cause,
      diagnostics: {
        path,
        reason: errorMessage(cause),
      },
    },
  );
};
