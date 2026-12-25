import { ArtifactResourceScope } from "../../src/resources/ArtifactResourceScope.js";

export const createInspectionResources = () => {
  const scope = new ArtifactResourceScope();
  return { owner: scope.forCloseOwners(), close: () => scope.close() };
};
