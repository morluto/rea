import {
  AnalysisCleanupLeaseGroup,
  ArtifactReaderFailure,
} from "../resources/index.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { providerCleanupErrorFromCloseRejections } from "../domain/analysisErrorCleanup.js";
import { childFailureDiagnostics } from "../domain/analysisErrorProjection.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "./classifyProviderFailure.js";

/** Rejected closes keep their own diagnostics, evidence and release authority. */
export const artifactCloseFailureDialect = (
  providerId: string,
  operation: string,
  fallbackResource: string | readonly string[],
): ProviderFailureDialect => ({
  providerId,
  operation,
  phase: "close",
  unclassified: (cause) => {
    const observation = ArtifactReaderFailure.cleanupObservation(
      cause,
      fallbackResource,
    );
    if (
      cause instanceof ArtifactReaderFailure &&
      cause.cleanupRejections !== undefined
    ) {
      const children = cause.cleanupRejections.map((rejection) => {
        const child = classifyProviderFailure(
          rejection.cause,
          artifactCloseFailureDialect(
            providerId,
            operation,
            rejection.cleanup.resources,
          ),
        );
        if (rejection.cleanupLeases === undefined)
          return { cause: rejection.cause, error: child, leased: false };
        const projection = childFailureDiagnostics(
          { cleanup_error: { error: child } },
          { reason: rejection.cleanup.reason },
        );
        const error = new ProviderCleanupError(
          providerId,
          rejection.cleanup.resources,
          projection.diagnostics ?? {},
          {
            cause: rejection.cause,
            operation,
            ...(projection.invocationDiagnostics === undefined
              ? {}
              : { invocationDiagnostics: projection.invocationDiagnostics }),
            ...(child.partialObservation === undefined
              ? {}
              : { partialObservation: child.partialObservation }),
          },
        );
        new AnalysisCleanupLeaseGroup(error, rejection.cleanupLeases);
        return { cause: rejection.cause, error, leased: true };
      });
      const diagnostics = childFailureDiagnostics(
        Object.fromEntries(
          children.map(({ error }, index) => [
            `cleanup_error_${index + 1}`,
            { error },
          ]),
        ),
        { reason: observation.reason },
      );
      const error = providerCleanupErrorFromCloseRejections(
        providerId,
        children.map(({ cause: rejection, error: child, leased }) => ({
          cause: rejection,
          cleanupOwner:
            leased ||
            (rejection instanceof AnalysisError &&
              rejection.cleanupIncomplete) ||
            (rejection instanceof ArtifactReaderFailure &&
              ((rejection.cleanup !== undefined &&
                rejection.cleanupLeases !== undefined) ||
                rejection.cleanupRejections !== undefined))
              ? child
              : undefined,
          unconfirmedResources: child.cleanupResources,
        })),
        diagnostics.diagnostics ?? {},
        {
          operation,
          message: observation.reason,
          ...(diagnostics.invocationDiagnostics === undefined
            ? {}
            : { invocationDiagnostics: diagnostics.invocationDiagnostics }),
        },
      );
      if (cause.partialObservation !== undefined)
        error.retainPartialObservation(cause.partialObservation);
      return error;
    }
    const error = new ProviderCleanupError(
      providerId,
      observation.resources,
      { reason: observation.reason },
      { cause, operation },
    );
    if (cause instanceof ArtifactReaderFailure) {
      if (cause.cleanup !== undefined && cause.cleanupLeases !== undefined)
        new AnalysisCleanupLeaseGroup(error, cause.cleanupLeases);
      if (cause.partialObservation !== undefined)
        error.retainPartialObservation(cause.partialObservation);
    }
    return error;
  },
});
