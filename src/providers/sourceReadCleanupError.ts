import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  bindArtifactFileCleanup,
  type ArtifactReaderFailure,
} from "../resources/index.js";

/** Report source-read descriptor cleanup that a provider client still owns. */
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
