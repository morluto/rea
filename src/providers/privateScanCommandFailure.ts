import type { ArtifactResourceScope } from "../resources/index.js";
import {
  classifyProviderOutcome,
  type ProviderOutcomeContext,
} from "../process/classifyProviderOutcome.js";
import { projectArtifactCommandFailure } from "./OwnedCommandCleanup.js";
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
) =>
  projectArtifactCommandFailure(cause, resources, operation, (outcome) =>
    outcome === undefined
      ? new ProviderAdapterError(providerId, operation, { cause })
      : classifyProviderOutcome(outcome, context),
  );
