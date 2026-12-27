import { onTestFinished } from "vitest";
import { ArtifactResourceScope } from "../../src/resources/ArtifactResourceScope.js";

export const createTestArtifactResourceScope = (): ArtifactResourceScope => {
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  return resources;
};
