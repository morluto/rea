import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { TOOL_CONTRACTS } from "../../../src/contracts/toolContracts.js";
import { GHIDRA_MUTATING_OPERATIONS } from "../../../src/ghidra/GhidraSessionValues.js";
import { hopperCapabilities } from "../../../src/hopper/HopperProviderCapabilities.js";

const contractMutatingOperations: ReadonlySet<string> = new Set(
  TOOL_CONTRACTS.filter((contract) => contract.effects.mutatesTarget).map(
    (contract) => contract.name,
  ),
);

const expectSubsetOfContracts = (
  provider: string,
  operations: Iterable<string>,
) => {
  for (const operation of operations)
    expect(
      contractMutatingOperations.has(operation),
      `${provider} mutating operation ${operation} has no contract declaring mutatesTarget`,
    ).toBe(true);
};

describe("provider mutating operation sets", () => {
  it("keeps Hopper mutating operations within the mutatesTarget contracts", () => {
    const operations = hopperCapabilities()
      .filter((capability) => capability.effects.mutatesArtifact)
      .map((capability) => capability.operation);
    expect(operations.length).toBeGreaterThan(0);
    expectSubsetOfContracts("Hopper", operations);
  });

  it("keeps Ghidra mutating operations within the mutatesTarget contracts", () => {
    expect(GHIDRA_MUTATING_OPERATIONS.size).toBeGreaterThan(0);
    expectSubsetOfContracts("Ghidra", GHIDRA_MUTATING_OPERATIONS);
  });

  it("keeps the Ghidra Java bridge mutating set equal to the TypeScript set", () => {
    const bridge = readFileSync(
      new URL("../../../bridge/ghidra/ReaGhidraBridge.java", import.meta.url),
      "utf8",
    );
    const body = bridge.match(
      /private static boolean isMutatingOperation\(String method\) \{([^}]*)\}/u,
    )?.[1];
    expect(
      body,
      "isMutatingOperation not found in the Ghidra bridge",
    ).toBeDefined();
    const javaOperations = new Set(
      [...body!.matchAll(/method\.equals\("([^"]+)"\)/gu)].map(
        (match) => match[1]!,
      ),
    );
    expect(javaOperations).toEqual(new Set(GHIDRA_MUTATING_OPERATIONS));
  });
});
