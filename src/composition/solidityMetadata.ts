import { SolidityMetadataBindingService } from "../application/evm/SolidityMetadataBindingService.js";
import { SolidityMetadataBindingProvider } from "../evm/SolidityMetadataBindingProvider.js";

export const createSolidityMetadataBindingService =
  (): SolidityMetadataBindingService =>
    new SolidityMetadataBindingService(new SolidityMetadataBindingProvider());
