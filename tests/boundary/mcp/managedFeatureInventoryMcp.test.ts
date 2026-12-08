import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { managedFeatureInventorySchema } from "../../../src/domain/managed/managedFeatureInventory.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { featureAssembly } from "../../fixtures/featureAssembly.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";

const completeEvidenceSchema = toolContract(
  "inventory_managed_features",
).outputSchema.safeExtend({ normalized_result: managedFeatureInventorySchema });

mcpTest(
  "advertises inventory_managed_features and inventories the assembly",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("A feature inventory must not start a deep provider");
    });
    const client = await mcp.connect(
      createServer(
        { kind: "session", session },
        {
          environment: testDeliveryEnvironment(
            process.env,
            "completeEvidenceByDefault",
          ),
        },
      ),
    );
    try {
      const advertised = (await client.listTools()).tools.find(
        (tool) => tool.name === "inventory_managed_features",
      );
      expect(advertised?.annotations).toMatchObject({
        readOnlyHint: false,
        idempotentHint: true,
      });
      const path = join(
        await createTestTempDirectory("rea-features-mcp-"),
        "Demo.dll",
      );
      await writeFile(path, featureAssembly());
      const response = await client.callTool({
        name: "inventory_managed_features",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const report = completeEvidenceSchema.parse(
        response.structuredContent,
      ).normalized_result;
      expect(report.enums.map(({ type }) => type)).toEqual(["Demo.Mode"]);
      expect(
        report.enum_arguments.map(({ enum: type, member }) => [type, member]),
      ).toEqual([
        ["Demo.Mode", "Advanced"],
        ["External.Shade", null],
        ["Demo.Mode", "Simple"],
      ]);
      expect(report.guid_literals).toHaveLength(1);
    } finally {
      await session.close();
    }
  },
);
