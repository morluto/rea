import { FileStringsService } from "../../application/binaryDiagnostics/FileStringsService.js";
import type { ArtifactResourceScope } from "../../resources/index.js";

export const createFileStringsService = (
  resources?: ArtifactResourceScope,
): FileStringsService => new FileStringsService(undefined, resources);
