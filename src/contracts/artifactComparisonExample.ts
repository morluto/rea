import { createEvidence } from "../domain/evidence.js";
import { jsonValueSchema } from "../domain/jsonValue.js";
import { rootArtifactInventoryExample } from "./rootArtifactInventoryExample.js";

const provider = {
  id: "rea-artifact",
  name: "REA artifact graph",
  version: "1",
} as const;

const inventoryEvidence = (path: string, digit: string) => {
  const sha = digit.repeat(64);
  const result = jsonValueSchema.parse(
    rootArtifactInventoryExample(sha, "file"),
  );
  return createEvidence({ path, sha256: sha, format: "file" }, provider, {
    operation: "inventory_artifact",
    parameters: {},
    result,
    confidence: "observed",
    authority: "shipped-artifact",
  });
};

/** Canonical complete inputs used to advertise artifact comparison. */
export const ARTIFACT_COMPARISON_EXAMPLE = {
  left: inventoryEvidence("fixture-left", "0"),
  right: inventoryEvidence("fixture-right", "1"),
} as const;
