import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  bindArtifactFileCleanup,
  type ArtifactReaderFailure,
} from "../resources/index.js";

export const providerSourceCleanupError = (
  providerId: string,
  cause: ArtifactReaderFailure,
  operation: string,
): AnalysisError => {
  const leases = cause.cleanupLeases ?? [];
  const failure = new ProviderCleanupError(
    providerId,
    cause.cleanup?.resources ?? [
      ...new Set(leases.flatMap((lease) => lease.cleanupResources ?? [])),
    ],
    { reason: cause.cleanup?.reason ?? cause.message },
    { operation, cause },
  );
  bindArtifactFileCleanup(cause, failure);
  return failure;
};

export const sourceReadCleanupFailure = (
  providerId: string,
  read: ArtifactReaderFailure,
  primary: AnalysisError | undefined,
  operation: string,
): AnalysisError => {
  const cleanup = providerSourceCleanupError(providerId, read, operation);
  return primary === undefined
    ? cleanup
    : analysisErrorWithCleanupDependencies(primary, cleanup, operation);
};
