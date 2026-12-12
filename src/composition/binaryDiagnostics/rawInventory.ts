import { RawInventoryService } from "../../application/binaryDiagnostics/RawInventoryService.js";
import type { ArtifactResourceScope } from "../../resources/index.js";

/** Provider-free raw file inventories and file-offset byte reads. */
export const createRawInventoryService = (
  resources?: ArtifactResourceScope,
): RawInventoryService => new RawInventoryService(undefined, resources);
