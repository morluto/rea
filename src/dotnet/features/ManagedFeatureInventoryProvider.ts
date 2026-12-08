import { inspectBufferedArtifact } from "../../providers/inspectBufferedArtifact.js";
import { MANAGED_FEATURE_INVENTORY_PROVIDER_IDENTITY } from "./ManagedFeatureInventoryProviderIdentity.js";
import {
  artifactFilePrimaryFacts,
  closeArtifactResources,
  projectStableArtifactFailure,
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
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import {
  artifactFileSizeConstraint,
  offlineArtifactFailureDialect,
} from "../../providers/offlineArtifactFailure.js";
import { inventoryManagedFeatures } from "./ManagedFeatureInventory.js";

const OPERATION = "inventory_managed_features";

const failureFor = (
  cause: unknown,
  input: InventoryManagedFeaturesInput,
  snapshot?: StableArtifactSnapshot,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  const snapshotBytes =
    input.max_snapshot_bytes ?? DEFAULT_MANAGED_SNAPSHOT_BYTES;
  return projectStableArtifactFailure(
    cause,
    classifyProviderFailure(
      facts.cause,
      offlineArtifactFailureDialect(facts, {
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
        fileSize: (failure) =>
          artifactFileSizeConstraint(
            OPERATION,
            MANAGED_FEATURE_INVENTORY_FORMAT,
            failure,
            managedSnapshotLimit(snapshotBytes),
          ),
      }),
    ),
    input.path,
    MANAGED_FEATURE_INVENTORY_PROVIDER_IDENTITY.id,
    OPERATION,
    snapshot,
  );
};

/** Feature inventory over one bounded, identity-checked managed assembly. */
export class ManagedFeatureInventoryProvider implements ManagedFeatureInventoryPort {
  readonly identity = MANAGED_FEATURE_INVENTORY_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      MANAGED_FEATURE_INVENTORY_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  inspect(input: InventoryManagedFeaturesInput, options?: ExecutionOptions) {
    return inspectBufferedArtifact(
      this.#resources,
      input,
      options,
      (selected) =>
        selected.max_snapshot_bytes ?? DEFAULT_MANAGED_SNAPSHOT_BYTES,
      inventoryManagedFeatures,
      failureFor,
    );
  }
}
