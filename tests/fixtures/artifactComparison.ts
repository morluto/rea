import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { compareArtifactEvidence } from "../../src/application/artifacts/ArtifactComparisonEvidence.js";
import { artifactInventorySubject } from "../../src/domain/artifactInventoryEvidence.js";
import { createEvidence, type Evidence } from "../../src/domain/evidence.js";
import { inventoryArtifact } from "./artifactInventory.js";
import { createTestTempDirectory } from "./temporaryDirectory.js";

const PROVIDER = {
  id: "rea-artifact-graph",
  name: "REA artifact graph",
  version: "1",
} as const;

export const observeArtifact = async (path: string): Promise<Evidence> => {
  const inventory = await inventoryArtifact(path);
  return createEvidence(artifactInventorySubject(path, inventory), PROVIDER, {
    operation: "inventory_artifact",
    parameters: {},
    result: inventory,
    confidence: "observed",
    authority: "shipped-artifact",
    limitations: inventory.limitations,
  });
};

export const compareArtifactInventories = async (
  left: Evidence,
  right: Evidence,
) => {
  const compared = compareArtifactEvidence({ left, right });
  if (!compared.ok) throw compared.error;
  return compared.value.comparison;
};

export const createArtifactFixtureComparison = async <Input>(
  prefix: string,
  encode: (input: Input) => Uint8Array,
) => {
  const root = await createTestTempDirectory(prefix);
  return {
    inspect: async (name: string, input: Input) => {
      const path = join(root, name);
      await writeFile(path, encode(input));
      return observeArtifact(path);
    },
    compare: compareArtifactInventories,
    memberChanges: async (left: Evidence, right: Evidence) =>
      (await compareArtifactInventories(left, right)).changes.filter(
        ({ logical_path }) => logical_path !== ".",
      ),
  };
};
