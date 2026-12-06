import { MANAGED_FEATURE_INVENTORY_PROVIDER_IDENTITY } from "./ManagedFeatureInventoryProviderIdentity.js";
import {
  artifactFilePrimaryFacts,
  closeArtifactResources,
  projectStableArtifactFailure,
  selectedFileRequirement,
  type StableArtifactSnapshot,
  readStableArtifact,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { ManagedFeatureInventoryPort } from "../../ports/managed/ManagedFeatureInventoryPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { AnalysisParameterLimit } from "../../domain/analysisSettings.js";
import {
  DEFAULT_MANAGED_REPRESENTATION_BYTES,
  DEFAULT_MANAGED_SNAPSHOT_BYTES,
  managedRepresentationLimit,
} from "../../domain/managed/managedInspectionLimits.js";
import {
  MANAGED_FEATURE_INVENTORY_FORMAT,
  managedFeatureInventoryBudgetLimit,
  type InventoryManagedFeaturesInput,
} from "../../domain/managed/managedFeatureInventory.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { err, ok } from "../../domain/result.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";
import { inventoryManagedFeatures } from "./ManagedFeatureInventory.js";

const OPERATION = "inventory_managed_features";

/** The selected snapshot ceiling, as the managed tools report it. */
const snapshotLimit = (effectiveValue: number): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter: "max_snapshot_bytes",
  effective_value: effectiveValue,
  unit: "bytes",
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
  default_value: DEFAULT_MANAGED_SNAPSHOT_BYTES,
  applies_at: "next_call",
});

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
          parseLimitConstraint(
            OPERATION,
            "file-size",
            decodeLimit(
              MANAGED_FEATURE_INVENTORY_FORMAT,
              failure.message,
              { name: "max_snapshot_bytes", maximum: snapshotBytes },
              { cause: failure },
            ),
            {
              retryable: false,
              limit: {
                ...snapshotLimit(snapshotBytes),
                ...selectedFileRequirement(failure),
              },
            },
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

  async inspect(
    input: InventoryManagedFeaturesInput,
    options?: ExecutionOptions,
  ) {
    let snapshot: StableArtifactSnapshot | undefined;
    try {
      snapshot = await this.#resources.run(() =>
        readStableArtifact(
          input.path,
          input.max_snapshot_bytes ?? DEFAULT_MANAGED_SNAPSHOT_BYTES,
          options?.signal,
          undefined,
          this.#resources,
        ),
      );
      return ok(
        inventoryManagedFeatures(
          snapshot.bytes,
          {
            path: input.path,
            sha256: snapshot.sha256,
            bytes: snapshot.bytes.length,
          },
          input,
        ),
      );
    } catch (cause) {
      return err(failureFor(cause, input, snapshot));
    }
  }
}
