import { FileBytesService } from "../../application/binaryDiagnostics/FileBytesService.js";
import type { ArtifactResourceScope } from "../../resources/index.js";

export const createFileBytesService = (
  resources?: ArtifactResourceScope,
): FileBytesService => new FileBytesService(undefined, resources);
