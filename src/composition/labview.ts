import { LabviewArtifactService } from "../application/labview/LabviewArtifactService.js";
import { LabviewArtifactProvider } from "../labview/LabviewArtifactProvider.js";
import type { ArtifactResourceScope } from "../resources/index.js";

export const createLabviewArtifactService = (
  resources?: ArtifactResourceScope,
): LabviewArtifactService =>
  new LabviewArtifactService(new LabviewArtifactProvider(resources));
