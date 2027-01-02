import { RawInventoryService } from "../../application/binaryDiagnostics/RawInventoryService.js";
import { createRootFormatClassifier } from "../../artifacts/inventory/rootFormatVerdict.js";
import type { ArtifactResourceScope } from "../../resources/index.js";

export const createRawInventoryService = (
  resources?: ArtifactResourceScope,
): RawInventoryService =>
  new RawInventoryService(createRootFormatClassifier, undefined, resources);
