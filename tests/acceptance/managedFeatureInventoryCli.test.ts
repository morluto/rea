import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { managedFeatureInventorySchema } from "../../src/domain/managed/managedFeatureInventory.js";
import { featureAssembly } from "../fixtures/featureAssembly.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const completeEvidenceSchema = toolContract(
  "inventory_managed_features",
).outputSchema.safeExtend({ normalized_result: managedFeatureInventorySchema });

const write = async () => {
  const path = join(
    await createTestTempDirectory("rea-features-cli-"),
    "Demo.dll",
  );
  await writeFile(path, featureAssembly());
  return path;
};

cliTest(
  "inventory-managed-features lists enums, enum arguments and GUID literals",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: ["inventory-managed-features", await write(), "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = completeEvidenceSchema.parse(result.json).normalized_result;
    expect(report.enums[0]).toMatchObject({
      type: "Demo.Mode",
      kind_name: true,
      argument_sites: 2,
    });
    expect(report.enum_arguments).toHaveLength(3);
    expect(report.guid_literals[0]?.value).toBe(
      "44eca225-98f6-489c-b97a-03163e83ce7e",
    );
    expect(report.coverage.status).toBe("complete");
  },
);

cliTest(
  "inventory-managed-features names the row budget it exhausted",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: [
        "inventory-managed-features",
        await write(),
        "--max-entries",
        "2",
        "--json",
      ],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      details: { limit: { parameter: "max_entries", effective_value: 2 } },
    });
  },
);
