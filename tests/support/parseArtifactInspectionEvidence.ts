import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import {
  artifactInspectionResultSchema,
  type ArtifactInspectionResult,
} from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";

export const parseArtifactInspectionEvidence = (value: unknown) =>
  artifactInspectionResultSchema.parse(parseEvidence(value).normalized_result);

export const parseArtifactInventorySubstep = (
  inspection: ArtifactInspectionResult,
) =>
  artifactInventoryResultSchema.parse(
    inspection.substeps.find((step) => step.operation === "inventory_artifact")
      ?.evidence.normalized_result,
  );
