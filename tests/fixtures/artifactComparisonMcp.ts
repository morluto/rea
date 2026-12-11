import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { artifactComparisonResultSchema } from "../../src/domain/artifactComparison.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence, type Evidence } from "../../src/domain/evidence.js";
import { connectLocalToolsMcp } from "./localToolsMcp.js";
import { createTestTempDirectory } from "./temporaryDirectory.js";

/** Return the inventory Evidence that an artifact inspection retains. */
export const inventoryEvidence = (inspection: unknown): Evidence => {
  const inventory = artifactInspectionResultSchema
    .parse(parseEvidence(inspection).normalized_result)
    .substeps.find(
      ({ operation }) => operation === "inventory_artifact",
    )?.evidence;
  if (inventory === undefined) throw new Error("Missing inventory Evidence");
  return parseEvidence(inventory);
};

/** Inspect artifact files and compare their inventories through MCP. */
export async function connectArtifactComparisonMcp(
  environment?: Readonly<Record<string, string>>,
) {
  const { call } = await connectLocalToolsMcp(environment);
  const inspect = async (path: string): Promise<Evidence> => {
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    const response = await call("inspect_artifact", {});
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    return inventoryEvidence(response.structuredContent);
  };
  const compare = async (left: Evidence, right: Evidence) => {
    const response = await call("compare_artifacts", { left, right });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    return artifactComparisonResultSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
  };
  return { call, inspect, compare };
}

/** Write each encoded test artifact before inspecting it in a fresh MCP session. */
export async function connectArtifactFixtureComparison<Input>(
  prefix: string,
  encode: (input: Input) => Uint8Array,
) {
  const root = await createTestTempDirectory(prefix);
  const { inspect, compare } = await connectArtifactComparisonMcp();
  return {
    inspect: async (name: string, input: Input) => {
      const path = join(root, name);
      await writeFile(path, encode(input));
      return inspect(path);
    },
    compare,
    memberChanges: async (left: Evidence, right: Evidence) =>
      (await compare(left, right)).changes.filter(
        ({ logical_path }) => logical_path !== ".",
      ),
  };
}
