import { ManagedFeatureInventoryService } from "../application/managed/ManagedFeatureInventoryService.js";
import { ManagedFeatureInventoryProvider } from "../dotnet/features/ManagedFeatureInventoryProvider.js";

/** Compose a read-only feature inventory without loading or running the assembly. */
export const createManagedFeatureInventoryService =
  (): ManagedFeatureInventoryService =>
    new ManagedFeatureInventoryService(new ManagedFeatureInventoryProvider());
