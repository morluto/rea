import { fixedAllowanceOptions } from "../../../domain/fixedAllowanceRemediation.js";
import { AnalysisError } from "../../../domain/analysisErrorBase.js";
import {
  AnalysisTargetFailureError,
  AnalysisResourceConstraintError,
} from "../../../domain/analysisErrorCore.js";
import { ArtifactOperationError } from "../../../domain/artifactOperationError.js";
import {
  PLAYWRIGHT_TRACE_OPERATION as operation,
  playwrightTraceLimitRecovery,
  type PlaywrightTraceLimits,
} from "../../../domain/playwrightTrace/playwrightTrace.js";
import {
  ArtifactReaderFailure,
  zipPackageConstraint,
  artifactFileCancellationError,
  stableArtifactInputFailure,
  readerIntegrityFailure,
  artifactOperationReason,
  projectSelectedArtifactFileFailure,
} from "../../../resources/index.js";
import type { ArtifactMemberCount } from "../../../domain/artifactReaderLimits.js";

export const traceFailure = (
  cause: unknown,
  path: string,
  limits: PlaywrightTraceLimits,
  memberCount: ArtifactMemberCount | undefined,
): AnalysisError => {
  if (cause instanceof AnalysisError) return cause;
  if (cause instanceof ArtifactReaderFailure) {
    if (cause.reason === "cancelled")
      return artifactFileCancellationError(operation, cause);
    if (cause.reason === "integrity")
      return readerIntegrityFailure(operation, path, cause);
    if (cause.reason === "limit") {
      const refusal = zipPackageConstraint(
        operation,
        cause,
        memberCount,
        fixedAllowanceOptions(
          "The Playwright trace ZIP expansion allowance (derived from the archive size)",
          "parser",
        ).fixedAllowance,
      );
      if (refusal !== undefined) return refusal;
      return new AnalysisResourceConstraintError(
        operation,
        cause.boundary ?? "memory",
        cause.message,
        { max_metadata_bytes: limits.metadata_bytes },
        { cause, ...playwrightTraceLimitRecovery("metadata_bytes", limits) },
      );
    }
    if (cause.parseFailure !== undefined)
      return new AnalysisTargetFailureError(
        operation,
        path,
        cause.parseFailure,
        { cause },
      );
    if (cause.reason === "path")
      return stableArtifactInputFailure(cause, operation);
    return new ArtifactOperationError(
      operation,
      artifactOperationReason(cause),
      undefined,
      cause.message,
      { cause },
    );
  }
  const selected = projectSelectedArtifactFileFailure(
    cause,
    operation,
    path,
    "trace archive",
  );
  if (selected !== undefined) return selected;
  return new ArtifactOperationError(
    operation,
    "io",
    undefined,
    "Trace archive could not be read.",
    { cause },
  );
};
