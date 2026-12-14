import { FileStringsService } from "../../application/binaryDiagnostics/FileStringsService.js";
import type { ArtifactResourceScope } from "../../resources/index.js";

/** Provider-free printable-string listing for any local file. */
export const createFileStringsService = (
  resources?: ArtifactResourceScope,
): FileStringsService => new FileStringsService(undefined, resources);
