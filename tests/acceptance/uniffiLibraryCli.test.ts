import { afterAll, expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { uniffiLibrarySchema } from "../../src/domain/native/uniffiLibrary.js";
import { isRecord } from "../../src/kernel/isRecord.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import { engineLibrary } from "../fixtures/uniffiLibrary.js";
import { createSharedCliRunner } from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";
import { callStructured } from "../support/mcp/mcpFixture.js";

const operation = "inspect_uniffi_library";
const command = "inspect-uniffi-library";
const flag = "--max-entries";
const runCli = createSharedCliRunner(afterAll);
const completeEvidenceSchema = toolContract(operation).outputSchema.safeExtend({
  normalized_result: uniffiLibrarySchema,
});

fileInspectionTest(
  "compares UniFFI interfaces across CLI and MCP at the export limit",
  async ({ client }) => {
    await expectInspectionHints(client, operation);
    const path = await createTestTempFile(
      "rea-uniffi-",
      "engine.dll",
      engineLibrary(),
    );
    const cli = (rows?: number) =>
      runCli([
        command,
        path,
        ...(rows === undefined ? [] : [flag, String(rows)]),
        "--json",
      ]);
    const inspect = async (rows?: number) => {
      const result = await cli(rows);
      expect(result.exitCode, result.stderr).toBe(0);
      const reply = await callStructured(
        client,
        operation,
        rows === undefined ? { path } : { path, max_entries: rows },
      );
      expectCliMcpEvidenceParity(result.json, reply, path);
      return completeEvidenceSchema.parse(reply);
    };

    const { normalized_result: report } = await inspect();
    expect(report).toMatchObject({
      format: "pe",
      coverage: { status: "complete", exports: 7, uniffi_exports: 7 },
      namespaces: [
        {
          name: "engine",
          contract_version: 26,
          functions: [{ name: "version", checksum: 0x422e }],
          objects: [
            {
              name: "engine",
              constructors: [{ name: "new", checksum: null }],
              methods: [{ name: "search", checksum: 7 }],
              free: true,
            },
          ],
        },
      ],
    });

    for (const rows of [2, 6]) {
      const result = await cli(rows);
      expect(result.exitCode).toBe(1);
      const { error } = parseMcpToolError(
        await client.callTool({
          name: operation,
          arguments: { path, max_entries: rows },
        }),
      );
      expect(error.code).toBe("resource_constraint");
      const limit = error.details?.limit;
      if (!isRecord(limit)) throw new Error("Missing export limit");
      expect(limit).toMatchObject({
        parameter: "max_entries",
        effective_value: rows,
        required_value: 7,
        unit: "count",
      });
      expect(limit).not.toHaveProperty("cli_flag");
      expect(result.json).toEqual({
        ...error,
        details: { ...error.details, limit: { ...limit, cli_flag: flag } },
        remediation: { action: expect.stringContaining(flag) },
      });
    }

    const retry = await inspect(7);
    expect(retry.parameters).toMatchObject({ max_entries: 7 });
    expect(retry.normalized_result).toEqual(report);
  },
);
