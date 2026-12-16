import { ModelArtifactService } from "../application/model/ModelArtifactService.js";
import { ModelArtifactProvider } from "../model/ModelArtifactProvider.js";

export const createModelArtifactService = (): ModelArtifactService =>
  new ModelArtifactService(new ModelArtifactProvider());
