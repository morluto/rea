import type { ArtifactInventorySnapshot } from "./artifactInventorySnapshot.js";
import type { ArtifactExtractionResult } from "./artifactGraph.js";

export type ArtifactInventoryPartialObservation = {
  readonly kind: "artifact-inventory";
  readonly inventory: ArtifactInventorySnapshot;
};

export type ArtifactExtractionPartialObservation = {
  readonly kind: "artifact-extraction";
  readonly extraction: ArtifactExtractionResult;
};
