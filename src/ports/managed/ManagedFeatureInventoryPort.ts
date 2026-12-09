import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InventoryManagedFeaturesInput,
  ManagedFeatureInventory,
} from "../../domain/managed/managedFeatureInventory.js";
import type { Result } from "../../domain/result.js";

/** Stable read and feature inventory, without loading or running the assembly. */
export interface ManagedFeatureInventoryPort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: InventoryManagedFeaturesInput,
    options?: ExecutionOptions,
  ): Promise<Result<ManagedFeatureInventory, AnalysisError>>;
}
