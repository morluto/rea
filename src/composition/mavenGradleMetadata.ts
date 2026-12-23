import type { MavenGradleMetadataPort } from "../ports/java/MavenGradleMetadataPort.js";
import { MavenGradleMetadataService } from "../application/java/MavenGradleMetadataService.js";
import { MavenGradleMetadataProvider } from "../java/MavenGradleMetadataProvider.js";

export const createMavenGradleMetadataService =
  (): MavenGradleMetadataService => {
    const provider: MavenGradleMetadataPort = new MavenGradleMetadataProvider();
    return new MavenGradleMetadataService(provider);
  };
