import {
  ArtifactFileCleanupFailure,
  ArtifactReaderFailure,
  artifactFilePrimaryFacts,
  bindArtifactFileCleanup,
  type ArtifactFilePrimaryFacts,
} from "../resources/index.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { cancelledBy, carriedReason } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";

/** Retain a failed native file close alongside the producer's physical outcome. */
export const projectNativeFileCleanupFailure = (
  cause: unknown,
  options: {
    readonly providerId: string;
    readonly operation: string;
    readonly classifyPrimary: (
      facts: ArtifactFilePrimaryFacts,
    ) => AnalysisError;
  },
): ProviderCleanupError | undefined => {
  if (!(cause instanceof ArtifactReaderFailure) || cause.cleanup === undefined)
    return undefined;
  const { operation, providerId, classifyPrimary } = options;
  const physical =
    cause instanceof ArtifactFileCleanupFailure
      ? cause.fileCleanupFailure
      : undefined;
  const previous =
    physical?.outcome.kind === "failed"
      ? classifyPrimary(artifactFilePrimaryFacts(cause))
      : physical?.completionCancellation === undefined
        ? undefined
        : cancelledBy(
            operation,
            carriedReason(physical.completionCancellation.reason),
          );
  const failure = new ProviderCleanupError(
    providerId,
    cause.cleanup.resources,
    {
      reason: cause.cleanup.reason,
      previous_error:
        previous === undefined ? null : projectAnalysisError(previous),
    },
    { operation, cause, cleanupPrimary: previous },
  );
  bindArtifactFileCleanup(cause, failure);
  return failure;
};
