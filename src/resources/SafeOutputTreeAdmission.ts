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
          // The argument is a well-formed path; the selected location's state
          // refused it, so re-reading the schema cannot help.
          remediationAction: `Choose a ${field} that does not exist yet, as an absolute path under an existing directory this user can write, or remove the existing one if it is yours; then retry.`,
          conformsToInputContract: true,
        },
        [{ path: [field], reason: "invalid_value", message: refusal.message }],
      );
};
