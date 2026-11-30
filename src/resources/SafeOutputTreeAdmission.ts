import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";

/**
 * `SafeOutputTree.create` refused the caller's selected destination itself:
 * a relative or reserved root, an existing root, or an accepted existing root
 * that is not an empty directory, or an unavailable parent observed during
 * destination admission.
 * Setup failures after a tree is acquired are not refusals of the selection.
 */
export class SafeOutputTreeDestinationRefusal extends ArtifactReaderFailure {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super("path", message, options);
    this.name = "SafeOutputTreeDestinationRefusal";
  }
}

/**
 * Attribute a destination refusal to the caller's selected directory argument.
 * `create` rethrows a refusal of an accepted existing root directly, because
 * the caller still owns that directory. A wrapped
 * `SafeOutputTreeCreationFailure` is still recognized. Every other failure,
 * including acquired-tree setup failures, keeps its artifact semantics.
 */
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
          remediationAction: outputDirectoryNextStep(field, refusal.message),
          conformsToInputContract: true,
        },
        [{ path: [field], reason: "invalid_value", message: refusal.message }],
      );
};

/** The caller's next step for a destination the schema already accepts. */
const outputDirectoryNextStep = (field: string, message: string): string => {
  if (message === "Output root already exists")
    return `The selected ${field} already exists. Choose another path, then retry.`;
  if (message === "Output root must be absolute")
    return `Pass an absolute path for ${field}, then retry.`;
  return `${message} Correct ${field}, then retry.`;
};
