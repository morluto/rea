
import { ModelArtifactService } from "../application/model/ModelArtifactService.js";
import { ModelArtifactProvider } from "../model/ModelArtifactProvider.js";
import type { ModelArtifactPort } from "../ports/model/ModelArtifactPort.js";

export const createModelArtifactService = (
  provider: ModelArtifactPort = new ModelArtifactProvider(),
): ModelArtifactService => new ModelArtifactService(provider);
