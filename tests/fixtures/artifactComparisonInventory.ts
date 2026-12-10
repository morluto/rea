import { ARTIFACT_COMPARISON_EXAMPLE } from "../../src/contracts/artifactComparisonExample.js";
import type { ArtifactInventorySnapshot } from "../../src/domain/artifactInventorySnapshot.js";
import { createEvidence } from "../../src/domain/evidence.js";

export const observedFileInventoryEvidence = (
  inventory: ArtifactInventorySnapshot,
  path: string,
  format = inventory.manifest.root_format,
) =>
  createEvidence(
    {
      path,
      sha256: inventory.manifest.root_sha256,
      format,
    },
    ARTIFACT_COMPARISON_EXAMPLE.left.provider,
    {
      operation: "inventory_artifact",
      parameters: {},
      result: inventory,
      confidence: "observed",
      authority: "shipped-artifact",
    },
  );
