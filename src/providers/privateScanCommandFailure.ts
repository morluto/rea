import type { ArtifactResourceScope } from "../resources/index.js";
import { providerOutcomeOf } from "../process/ProviderOutcome.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import {
  classifyProviderOutcome,
  type ProviderOutcomeContext,
} from "../process/classifyProviderOutcome.js";
import {
  processInspectionCancellationError,
  retainArtifactCommandCleanup,
  retainProcessInspectionCleanup,
} from "./OwnedCommandCleanup.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";

/** The provider and operation a private-snapshot command runs for. */
export interface PrivateScanCommandOwner {
  readonly providerId: string;
  readonly operation: string;
}

/**
 * Classify one private-snapshot command run through the shared command
 * outcome owner and move any unresolved process cleanup to the provider
 * scope, which retries it before the next run and on close.
 */
export const privateScanCommandFailure = (
  { providerId, operation }: PrivateScanCommandOwner,
  cause: unknown,
  context: ProviderOutcomeContext,
  resources: ArtifactResourceScope,
) => {
  if (cause instanceof AnalysisError) return cause;
  const outcome = providerOutcomeOf(cause);
  // A command that exited 0 failed only because its cleanup is unproven.
  if (
    outcome?.kind === "exited" &&
    outcome.exitCode === 0 &&
    outcome.signal === null
  ) {
    const [cleanup, ...more] = retainArtifactCommandCleanup(
      cause,
      resources,
      operation,
      outcome.output === undefined
        ? undefined
        : { capturedOutput: capturedProviderOutput(outcome.output.snapshot) },
    );
    if (cleanup !== undefined)
      return more.reduce(
        (primary, failure) =>
          analysisErrorWithCleanupDependencies(primary, failure, operation),
        cleanup,
      );
  }
  const primary =
    processInspectionCancellationError(cause, operation) ??
    (outcome === undefined
      ? new ProviderAdapterError(providerId, operation, { cause })
      : classifyProviderOutcome(outcome, context));
  return retainProcessInspectionCleanup(cause, primary, resources, operation);
};
