import { ManagedFeatureInventoryService } from "../application/managed/ManagedFeatureInventoryService.js";
import { ManagedFeatureInventoryProvider } from "../dotnet/features/ManagedFeatureInventoryProvider.js";

export const createManagedFeatureInventoryService =
  (): ManagedFeatureInventoryService =>
    new ManagedFeatureInventoryService(new ManagedFeatureInventoryProvider());
