import { inspectScopedBufferedArtifact } from "../../providers/inspectBufferedArtifact.js";
import { MANAGED_FEATURE_INVENTORY_PROVIDER_IDENTITY } from "./ManagedFeatureInventoryProviderIdentity.js";
import {
  assertArtifactReadActive,
  closeArtifactScope,
  yieldArtifactRead,
  type StableArtifactSnapshot,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { ManagedFeatureInventoryPort } from "../../ports/managed/ManagedFeatureInventoryPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  DEFAULT_MANAGED_REPRESENTATION_BYTES,
  DEFAULT_MANAGED_SNAPSHOT_BYTES,
  managedRepresentationLimit,
  managedSnapshotLimit,
} from "../../domain/managed/managedInspectionLimits.js";
import {
  MANAGED_FEATURE_INVENTORY_FORMAT,
  managedFeatureInventoryBudgetLimit,
  type InventoryManagedFeaturesInput,
} from "../../domain/managed/managedFeatureInventory.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import { artifactFileSizeConstraintFor } from "../../providers/offlineArtifactFailure.js";
import { inventoryManagedFeaturesSteps } from "./ManagedFeatureInventory.js";

const OPERATION = "inventory_managed_features";

const failureFor = (
  cause: unknown,
  input: InventoryManagedFeaturesInput,
  snapshot?: StableArtifactSnapshot,
) => {
  const snapshotBytes =
    input.max_snapshot_bytes ?? DEFAULT_MANAGED_SNAPSHOT_BYTES;
  return projectOfflineArtifactFailure(
    cause,
    {
      operation: OPERATION,
      providerId: MANAGED_FEATURE_INVENTORY_PROVIDER_IDENTITY.id,
      path: input.path,
      description: "managed assembly",
      recognise: (failure) => {
        if (!isParseLimit(failure, MANAGED_FEATURE_INVENTORY_FORMAT))
          return undefined;
        const { name } = failure.failure.limit;
        const limit =
          name === "max_entries" || name === "max_text_bytes"
            ? managedFeatureInventoryBudgetLimit(name, input[name])
            : name === "max_metadata_representation_bytes"
              ? managedRepresentationLimit(
                  input.max_metadata_representation_bytes ??
                    DEFAULT_MANAGED_REPRESENTATION_BYTES,
                )
              : undefined;
        if (limit === undefined) return undefined;
        return parseLimitConstraint(OPERATION, "memory", failure, {
          retryable: false,
          limit,
        });
      },
      fileSize: artifactFileSizeConstraintFor(
        OPERATION,
        MANAGED_FEATURE_INVENTORY_FORMAT,
        () => managedSnapshotLimit(snapshotBytes),
      ),
    },
    snapshot,
  );
};

export class ManagedFeatureInventoryProvider implements ManagedFeatureInventoryPort {
  readonly identity = MANAGED_FEATURE_INVENTORY_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      MANAGED_FEATURE_INVENTORY_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  inspect(input: InventoryManagedFeaturesInput, options?: ExecutionOptions) {
    const signal = options?.signal;
    return inspectScopedBufferedArtifact(
      this.#resources,
      {
        ...input,
        max_file_bytes:
          input.max_snapshot_bytes ?? DEFAULT_MANAGED_SNAPSHOT_BYTES,
      },
      options,
      async (bytes, artifact) => {
        assertArtifactReadActive(signal);
        const steps = inventoryManagedFeaturesSteps(bytes, artifact, input);
        try {
          while (true) {
            const step = steps.next();
            if (signal !== undefined) await yieldArtifactRead(signal);
            if (step.done) return step.value;
          }
        } finally {
          steps.return(undefined as never);
        }
      },
      failureFor,
    );
  }
}
