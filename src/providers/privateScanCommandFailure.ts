import type { ArtifactResourceScope } from "../resources/index.js";
import {
  classifyProviderOutcome,
  type ProviderOutcomeContext,
} from "../process/classifyProviderOutcome.js";
import { projectArtifactCommandFailure } from "./OwnedCommandCleanup.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";

export interface PrivateScanCommandOwner {
  readonly providerId: string;
  readonly operation: string;
}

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
