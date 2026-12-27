import { PeResourcesService } from "../../application/binaryDiagnostics/PeResourcesService.js";
import { PeResourcesProvider } from "../../native/pe/PeResourcesProvider.js";

export const createPeResourcesService = (): PeResourcesService =>
  new PeResourcesService(new PeResourcesProvider());
