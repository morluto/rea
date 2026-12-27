import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import {
  PE_LOAD_CONFIG_FIXTURE,
  peLoadConfigImage,
} from "../../src/native/pe/PeLoadConfig.fixture.js";
import { isRecord } from "../../src/kernel/isRecord.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";
import { callStructured } from "../support/mcp/mcpFixture.js";

const operation = "inspect_pe_load_config";
const command = "inspect-pe-load-config";
const schema = toolContract(operation).outputSchema;

const inspect = async (cli: TestCli, root: string, bytes: Buffer) => {
  const path = join(root, "app.exe");
  await writeFile(path, bytes);
  const result = await cli.run({
    arguments: [command, "app.exe", "--json"],
    cwd: root,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const call = await cli.sharedMcpCall!();
  const response = await call(operation, { path });
  expect(response.isError).not.toBe(true);
  expectCliMcpEvidenceParity(
    result.json,
    response.structuredContent,
    "app.exe",
  );
  const evidence = schema.parse(result.json);
  expect(evidence.subject?.local_path).toBe(path);
  expect((await readFile(path)).equals(bytes)).toBe(true);
  return evidence.normalized_result;
};

for (const bits of [32, 64] as const) {
  cliTest(
    `reads a valid PE${bits} load config across CLI and MCP`,
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-pe-config-valid-");
      const report = await inspect(cli, root, peLoadConfigImage({ bits }));
      expect(report.bits).toBe(bits);
      const base = bits === 32 ? 0x10000000n : 0x180000000n;
      const rawStart = base + BigInt(PE_LOAD_CONFIG_FIXTURE.rawDataRva);
      const rawEnd = rawStart + BigInt(PE_LOAD_CONFIG_FIXTURE.rawDataSize);
      expect(report.tls).toMatchObject({
        start_address_of_raw_data: `0x${rawStart.toString(16)}`,
        end_address_of_raw_data: `0x${rawEnd.toString(16)}`,
        raw_data_size: 0x80,
        raw_data_file_offset: 0x0a00,
        raw_data_section: ".data",
      });
      expect(report.tls?.callbacks).toHaveLength(3);
      expect(report.tls?.callbacks[0]?.file_offset).toBe(0x1600);
      expect(report.load_config).toMatchObject({
        dynamic_value_reloc_table_offset:
          PE_LOAD_CONFIG_FIXTURE.dynamicRelocOffset,
        dynamic_value_reloc_table_section:
          PE_LOAD_CONFIG_FIXTURE.dynamicRelocSection,
        guard_flags: {
          raw: 0x500,
          flags: expect.arrayContaining(["IMAGE_GUARD_CF_INSTRUMENTED"]),
        },
      });
    },
  );

  cliTest(
    `reports PE${bits} TLS template metadata across section extent boundaries`,
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-pe-config-padding-cli-");
      for (const [range, virtualSize, fileOffset, section] of [
        [[0x2010, 0x2020], 0x20, 0x1610, ".text"],
        [[0x2010, 0x2020], 0, 0x1610, ".text"],
        [[0x2180, 0x2280], undefined, null, ".text"],
        [[0x2200, 0x2300], undefined, null, ".text"],
        [[0x2010, 0x2020], 0x10, null, null],
      ] as const) {
        const zeroFillCallback = virtualSize === undefined;
        const bytes = peLoadConfigImage({
          bits,
          zeroFillCallback,
          ...(virtualSize === undefined
            ? {}
            : { textVirtualSize: virtualSize }),
          rawDataRange: range,
        });
        const report = await inspect(cli, root, bytes);
        const base = bits === 32 ? 0x10000000n : 0x180000000n;
        expect(report.tls).toMatchObject({
          start_address_of_raw_data: `0x${(base + BigInt(range[0])).toString(16)}`,
          end_address_of_raw_data: `0x${(base + BigInt(range[1])).toString(16)}`,
          raw_data_size: range[1] - range[0],
          raw_data_file_offset: fileOffset,
          raw_data_section: section,
        });
        expect(report.tls?.callbacks).toHaveLength(zeroFillCallback ? 1 : 3);
        expect(report.load_config?.guard_flags?.raw).toBe(0x500);
      }
    },
  );
}

cliTest(
  "refuses short callback budgets and recovers at the exact count across CLI and MCP",
  async ({ cli }) => {
    const path = await createTestTempFile(
      "rea-pe-config-budget-",
      "app.exe",
      peLoadConfigImage(),
    );
    const call = await cli.sharedMcpCall!();
    const flag = "--max-callbacks";
    const inspectWithLimit = (count: number) =>
      cli.run({ arguments: [command, path, flag, String(count), "--json"] });
    for (const count of [1, 2]) {
      const result = await inspectWithLimit(count);
      expect(result.exitCode).toBe(1);
      const { error } = parseMcpToolError(
        await call(operation, { path, max_callbacks: count }),
      );
      expect(error).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        details: {
          reported_limits: { boundary: "callbacks", maximum: count },
          limit: {
            parameter: "max_callbacks",
            effective_value: count,
            unit: "count",
          },
        },
      });
      const limit = error.details?.limit;
      if (!isRecord(limit)) throw new Error("Missing callback limit");
      expect(limit).not.toHaveProperty("cli_flag");
      expect(result.json).toEqual({
        ...error,
        details: { ...error.details, limit: { ...limit, cli_flag: flag } },
        remediation: {
          action: expect.stringContaining("Pass a larger --max-callbacks"),
        },
      });
    }
    const retried = await inspectWithLimit(3);
    expect(retried.exitCode, retried.stderr).toBe(0);
    const response = await call(operation, { path, max_callbacks: 3 });
    expect(response.isError).not.toBe(true);
    expectCliMcpEvidenceParity(retried.json, response.structuredContent, path);
    const evidence = schema.parse(retried.json);
    expect(evidence.parameters).toMatchObject({ max_callbacks: 3 });
    expect(evidence.normalized_result.tls?.callbacks).toHaveLength(3);
  },
);

fileInspectionTest(
  "advertises load config and requires an absolute MCP path without starting a deep provider",
  async ({ client }) => {
    await expectInspectionHints(client, operation);
    const path = await createTestTempFile(
      "rea-pe-config-mcp-",
      "app.exe",
      peLoadConfigImage(),
    );
    const invalid = await client.callTool({
      name: operation,
      arguments: { path: "app.exe" },
    });
    expect(invalid.isError).toBe(true);
    const reply = await callStructured(client, operation, { path });
    expect(schema.parse(reply).subject?.local_path).toBe(path);
  },
);
