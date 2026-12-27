import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence, type Evidence } from "../../src/domain/evidence.js";

export const inventoryEvidence = (inspection: unknown): Evidence => {
  const inventory = artifactInspectionResultSchema
    .parse(parseEvidence(inspection).normalized_result)
    .substeps.find(
      ({ operation }) => operation === "inventory_artifact",
    )?.evidence;
  if (inventory === undefined) throw new Error("Missing inventory Evidence");
  return parseEvidence(inventory);
};
