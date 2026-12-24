import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";

export class SafeOutputTreeDestinationRefusal extends ArtifactReaderFailure {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super("path", message, options);
    this.name = "SafeOutputTreeDestinationRefusal";
  }
}

export const outputDirectoryAdmissionRefusal = (
  operation: string,
  field: string,
  cause: unknown,
): unknown => {
  if (!(cause instanceof ArtifactReaderFailure) || cause.cleanup !== undefined)
    return cause;
  const refusal =
    cause instanceof SafeOutputTreeDestinationRefusal
      ? cause
      : cause.cause instanceof SafeOutputTreeDestinationRefusal
        ? cause.cause
        : undefined;
  return refusal === undefined
    ? cause
    : new AnalysisInputError(
        operation,
        {
          cause,
          userMessage: refusal.message,
          conformsToInputContract: true,
          remediationAction:
            "Choose a different destination path that resolves what the issue message reports, and rerun the call. REA never overwrites caller files.",
        },
        [{ path: [field], reason: "invalid_value", message: refusal.message }],
      );
};
