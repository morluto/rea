import { createHash } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, expect, it } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { canonicalOutputSchema } from "../fixtures/canonicalOutputSchema.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import { createCliCommandSession } from "../support/cli/cliCommandSession.js";
import {
  cliProcessEnvironment,
  definedCliEnvironment,
} from "../support/cli/cliFixture.js";
import { fileInspectionTest } from "../support/mcp/fileInspection.js";
import { callStructured } from "../support/mcp/mcpFixture.js";

const operation = "inspect_delphi_map";
const schema = toolContract(operation).outputSchema;
const cli = createCliCommandSession();
afterAll(() => cli.close());
const environment = definedCliEnvironment(cliProcessEnvironment(undefined));
const runCli = (path: string, flags: string[] = []) =>
  cli.run({
    arguments: ["inspect-delphi-map", path, "--json", ...flags],
    cwd: process.cwd(),
    environment,
  });

const mapText = [
  "\uFEFF Start     Length Name Class",
  " 0001:00400000 00003000H .text CODE",
  "",
  " Address Publics by Name",
  " 000A:00FE UnitA.Fóo",
  " 000A:00FE UnitA.Fóo",
  " 000A:00FE UnitA.Alias",
  " 0002:0020 UnitB.Fóo",
  "",
  " Address Publics by Value",
  " 000a:000000fe UnitA.Alias",
  " 000a:000000fe UnitA.Fóo",
  " 0002:00000020 UnitB.Fóo",
  "",
  "Line numbers for UnitA(VDisk\\Sample project (local)\\UnitA.pas) segment .text",
  " 0012 0001:0020 13 0001:0024",
  " 0012 0002:0020",
  " 17 0001:NOTHEX",
  "Bound resource files",
  "UnitA.DFM",
  "Program entry point at 0001:0020",
].join("\r\n");

fileInspectionTest(
  "reconciles exact MAP publics through CLI and MCP",
  async ({ client }) => {
    const path = await createTestTempFile(
      "rea-delphi-map-",
      "program.map",
      mapText,
    );
    const args = { path, address: "A:000FE", limit: 1 };
    const result = await runCli(path, [
      "--address",
      args.address,
      "--limit",
      "1",
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = await callStructured(client, operation, args);
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === operation,
    );
    const output = canonicalOutputSchema(operation);
    if (advertised === undefined || output === undefined)
      throw new Error("Missing MAP schemas");
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    expect(
      ajv.validate(advertised.inputSchema, args),
      JSON.stringify(ajv.errors),
    ).toBe(true);
    expect(ajv.validate(output, reply), JSON.stringify(ajv.errors)).toBe(true);
    expectCliMcpEvidenceParity(result.json, reply, path);
    const evidence = schema.parse(reply);
    expect(evidence.parameters).toEqual(args);
    expect(evidence.normalized_result).toMatchObject({
      artifact: { sha256: createHash("sha256").update(mapText).digest("hex") },
      compiler: null,
      executable_association: "unverified",
      page: { status: "complete", observed_matches: 2, next_offset: 1 },
      rows: [
        {
          kind: "public",
          address: "000A:00FE",
          symbol: "UnitA.Fóo",
          by_name: { first_line: 5, rows: 2 },
          by_value: { first_line: 12, rows: 1 },
        },
      ],
    });
    const second = schema.parse(
      await callStructured(client, operation, { ...args, offset: 1 }),
    );
    expect(second.normalized_result.rows).toMatchObject([
      { symbol: "UnitA.Alias" },
    ]);
    expect(second.normalized_result.page.next_offset).toBeNull();
    const unfiltered = schema.parse(
      await callStructured(client, operation, { path }),
    );
    expect(
      unfiltered.normalized_result.rows.map(
        (row) => row.kind === "public" && row.symbol,
      ),
    ).toEqual(["UnitA.Fóo", "UnitA.Alias", "UnitB.Fóo"]);
  },
);

fileInspectionTest(
  "preserves recorded source positions and partial coverage",
  async ({ client }) => {
    const path = await createTestTempFile(
      "rea-delphi-lines-",
      "program.map",
      mapText,
    );
    const args = { path, collection: "lines", address: "0001:20" };
    const result = await runCli(path, [
      "--collection",
      "lines",
      "--address",
      args.address,
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = await callStructured(client, operation, args);
    expectCliMcpEvidenceParity(result.json, reply, path);
    expect(schema.parse(reply).normalized_result).toMatchObject({
      tables: {
        lines: {
          first_header_line: 15,
          malformed_rows: 1,
          first_malformed_line: 18,
        },
      },
      rows: [
        {
          kind: "line",
          address: "0001:0020",
          source_line: "0012",
          source: "VDisk\\Sample project (local)\\UnitA.pas",
          map_line: 16,
        },
      ],
      page: { status: "partial", observed_matches: 1, next_offset: null },
    });
  },
);

it("distinguishes an absent table from text outside the admitted format", async () => {
  const path = await createTestTempFile(
    "rea-delphi-absent-",
    "program.map",
    "Start Length Name Class\n0001:00000000 00000010H .text CODE\n",
  );
  const result = await runCli(path);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(schema.parse(result.json).normalized_result.page).toMatchObject({
    status: "complete",
    table_present: false,
    observed_matches: 0,
  });

  const jsonPath = await createTestTempFile(
    "rea-source-map-",
    "app.js.map",
    '{"version":3}',
  );
  const invalid = await runCli(jsonPath);
  expect(invalid.exitCode).toBe(1);
  expect(invalid.json).toMatchObject({
    code: "invalid_request",
    details: { operation },
  });
});
