import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { managedFeatureInventorySchema } from "../../src/domain/managed/managedFeatureInventory.js";
import { isRecord } from "../../src/kernel/isRecord.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { featureAssembly } from "../fixtures/featureAssembly.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { createSharedCliRunner } from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";
import { callStructured } from "../support/mcp/mcpFixture.js";

const operation = "inventory_managed_features";
const command = "inventory-managed-features";
const flag = "--max-entries";
const runCli = createSharedCliRunner(afterAll);
const completeEvidenceSchema = toolContract(operation).outputSchema.safeExtend({
  normalized_result: managedFeatureInventorySchema,
});

fileInspectionTest(
  "compares managed feature Evidence across CLI and MCP before and after row limit refusals",
  async ({ client }) => {
    await expectInspectionHints(client, operation);
    const path = join(
      await createTestTempDirectory("rea-features-"),
      "Demo.dll",
    );
    await writeFile(path, featureAssembly());

    const cliInventory = (rows?: number) => {
      const options = rows === undefined ? [] : [flag, String(rows)];
      return runCli([command, path, ...options, "--json"]);
    };
    const inventory = async (rows?: number) => {
      const result = await cliInventory(rows);
      expect(result.exitCode, result.stderr).toBe(0);
      const reply = await callStructured(
        client,
        operation,
        rows === undefined ? { path } : { path, max_entries: rows },
      );
      expectCliMcpEvidenceParity(result.json, reply, path);
      return completeEvidenceSchema.parse(reply);
    };

    const { normalized_result: report } = await inventory();
    expect(report).toMatchObject({
      enums: [
        {
          type: "Demo.Mode",
          kind_name: true,
          argument_sites: 2,
          members: [
            { name: "Simple", value: "0" },
            { name: "Advanced", value: "5" },
          ],
        },
      ],
      enum_arguments: [
        { enum: "Demo.Mode", member: "Advanced" },
        { enum: "External.Shade", member: null },
        { enum: "Demo.Mode", member: "Simple" },
      ],
      guid_literals: [{ value: "44eca225-98f6-489c-b97a-03163e83ce7e" }],
      coverage: { status: "complete" },
    });

    // Two enum members, three argument sites and one GUID share the limit.
    for (const rows of [2, 5]) {
      const result = await cliInventory(rows);
      expect(result.exitCode).toBe(1);
      const { error } = parseMcpToolError(
        await client.callTool({
          name: operation,
          arguments: { path, max_entries: rows },
        }),
      );
      expect(error.code).toBe("resource_constraint");
      const limit = error.details?.limit;
      if (!isRecord(limit)) throw new Error("Missing inventory limit");
      expect(limit).toMatchObject({
        parameter: "max_entries",
        effective_value: rows,
        unit: "count",
      });
      expect(limit).not.toHaveProperty("cli_flag");
      expect(result.json).toEqual({
        ...error,
        details: { ...error.details, limit: { ...limit, cli_flag: flag } },
        remediation: { action: expect.stringContaining(flag) },
      });
    }

    const exact = await inventory(6);
    expect(exact.parameters).toMatchObject({ max_entries: 6 });
    expect(exact.normalized_result).toEqual(report);
  },
);
