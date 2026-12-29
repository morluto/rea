import { createHash } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, expect, it } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { delphiMapSchema } from "../../src/domain/native/delphiMap.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { canonicalOutputSchema } from "../fixtures/canonicalOutputSchema.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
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
  " 16x 0001:0024 17 0001:NOTHEX 18 0001:0020 19 NOTHEX:0000 20 0001:0020",
  " 21 0001:0020 22 23 0001:0020",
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
      program_entry_point: {
        first_declaration: { address: "0001:0020", map_line: 22 },
        declarations: 1,
      },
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
    const { program_entry_point: _added, ...legacyReport } =
      evidence.normalized_result;
    expect(delphiMapSchema.parse(legacyReport)).toEqual(legacyReport);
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

it("exports matching Delphi MAP pages with their continuation offsets", async () => {
  const path = await createTestTempFile(
    "rea-delphi-delimited-",
    "program.map",
    mapText,
  );
  for (const [format, offset, next, symbol] of [
    ["csv", 0, 1, "UnitA.Fóo"],
    ["tsv", 1, null, "UnitA.Alias"],
  ] as const) {
    const result = await cli.run({
      arguments: [
        "inspect-delphi-map",
        path,
        "--address",
        "A:000FE",
        "--limit",
        "1",
        "--offset",
        String(offset),
        "--format",
        format,
        "--filter-output",
        "normalized_result.rows",
        "--columns",
        "symbol",
      ],
      cwd: process.cwd(),
      environment,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const prefix = "# rea-delimited-v1 ";
    const [header, ...rows] = result.stdout.trimEnd().split(/\r?\n/u);
    expect(header?.startsWith(prefix)).toBe(true);
    expect(JSON.parse(header!.slice(prefix.length)).pagination).toEqual({
      offset,
      limit: 1,
      next_offset: next,
      observed_matches: 2,
      status: "complete",
      table_present: true,
    });
    expect(rows).toEqual(["symbol", symbol]);
  }
});

fileInspectionTest(
  "keeps MAP entry declaration provenance separate from public table coverage",
  async ({ client }) => {
    const text = [
      "Address Publics by Name",
      "000A:000F UnitA.Run",
      "Program entry point at 000A:GG",
      "Program entry point at 000A:000F",
      "program entry point at a:f",
      "Program entry point at",
      "",
      "Program entry point at 000a:0010",
      "Program entry point at 000b:0100",
    ].join("\n");
    const path = await createTestTempFile(
      "rea-delphi-entry-",
      "program.map",
      text,
    );
    const result = await runCli(path);
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = await callStructured(client, operation, { path });
    expectCliMcpEvidenceParity(result.json, reply, path);
    expect(schema.parse(reply).normalized_result).toMatchObject({
      executable_association: "unverified",
      program_entry_point: {
        first_declaration: { address: "000A:000F", map_line: 4 },
        declarations: 4,
        conflicting_declaration: { address: "000a:0010", map_line: 8 },
      },
      tables: { by_name: { malformed_rows: 0, first_malformed_line: null } },
      page: { status: "complete", table_present: true, observed_matches: 1 },
      limitations: expect.arrayContaining([
        "Skipped 2 malformed program entry point declarations. The first is at MAP line 3.",
      ]),
    });
  },
);

fileInspectionTest(
  "pages recorded MAP segments without binding them to an executable",
  async ({ client }) => {
    const text = [
      "Detailed map of segments",
      " 0001:000A 0003 C=CODE S=.text G=(none) M=UnitA ACBP=79",
      " 0002:0010 0004 C=DATA S=.data G=DGROUP M=UnitB",
      " 0001:000A 0005 C=CODE S=.text G=(none) M=BadAttributes ACBP=GG",
      " 0001:000A BADLEN C=CODE S=.text G=(none) M=Broken",
      " 0001:000A 0000 C=CODE S=.text G=(none) M=My Objects\\Two.obj ALIGN=8",
      "Address Publics by Value",
      " 0001:000A UnitA.Procedure",
      "",
    ].join("\r\n");
    const path = await createTestTempFile(
      "rea-delphi-segments-",
      "program.map",
      text,
    );
    const args = { path, collection: "segments", address: "1:a", limit: 1 };
    const result = await runCli(path, [
      "--collection",
      "segments",
      "--address",
      args.address,
      "--limit",
      "1",
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    const first = await callStructured(client, operation, args);
    expectCliMcpEvidenceParity(result.json, first, path);
    expect(schema.parse(first).normalized_result).toMatchObject({
      artifact: { sha256: createHash("sha256").update(text).digest("hex") },
      executable_association: "unverified",
      program_entry_point: null,
      tables: {
        segments: {
          first_header_line: 1,
          malformed_rows: 2,
          first_malformed_line: 4,
        },
      },
      page: {
        status: "partial",
        table_present: true,
        observed_matches: 2,
        next_offset: 1,
      },
      rows: [
        {
          kind: "segment",
          address: "0001:000A",
          length_hex: "0003",
          segment_class: "CODE",
          segment_name: ".text",
          segment_group: "(none)",
          module: "UnitA",
          attributes: { name: "ACBP", value: "79" },
          map_line: 2,
        },
      ],
    });
    const next = schema.parse(
      await callStructured(client, operation, { ...args, offset: 1 }),
    ).normalized_result;
    expect(next.rows).toMatchObject([
      {
        address: "0001:000A",
        length_hex: "0000",
        module: "My Objects\\Two.obj",
        attributes: { name: "ALIGN", value: "8" },
        map_line: 6,
      },
    ]);
    expect(next.page.next_offset).toBeNull();

    const otherSegment = schema.parse(
      await callStructured(client, operation, {
        path,
        collection: "segments",
        address: "2:10",
      }),
    ).normalized_result;
    expect(otherSegment.rows).toMatchObject([
      { module: "UnitB", segment_group: "DGROUP", attributes: null },
    ]);

    const defaults = schema.parse(
      await callStructured(client, operation, { path }),
    ).normalized_result;
    expect(defaults.rows).toMatchObject([{ symbol: "UnitA.Procedure" }]);
    expect(defaults.tables).not.toHaveProperty("segments");
    expect(defaults.page.status).toBe("complete");
  },
);

fileInspectionTest(
  "reports the linker segment summary independently of detailed MAP segments",
  async ({ client }) => {
    const text = [
      "Start Length Name Class",
      "0001:00404000 00000080H .text CODE",
      "0002:00410000 BADLENGTH .bad DATA",
      "0003:00412000 00000020H .data DATA",
      "Detailed map of segments",
      "0001:0000 0002 C=CODE S=.text G=(none) M=UnitA ACBP=79",
    ].join("\r\n");
    const path = await createTestTempFile(
      "rea-delphi-summary-",
      "program.map",
      text,
    );
    const args = { path, collection: "segment_summary", limit: 1 };
    const result = await runCli(path, [
      "--collection",
      args.collection,
      "--limit",
      "1",
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    const summary = await callStructured(client, operation, args);
    expectCliMcpEvidenceParity(result.json, summary, path);
    const report = schema.parse(summary).normalized_result;
    expect(report).toMatchObject({
      executable_association: "unverified",
      collection: "segment_summary",
      tables: {
        segment_summary: {
          first_header_line: 1,
          malformed_rows: 1,
          first_malformed_line: 3,
        },
      },
      rows: [
        {
          kind: "segment_summary",
          address: "0001:00404000",
          length_hex: "00000080",
          segment_name: ".text",
          segment_class: "CODE",
          map_line: 2,
        },
      ],
      page: {
        status: "partial",
        table_present: true,
        observed_matches: 2,
        next_offset: 1,
      },
    });
    expect(report.tables).not.toHaveProperty("segments");
    const next = schema.parse(
      await callStructured(client, operation, { ...args, offset: 1 }),
    ).normalized_result;
    expect(next.rows).toMatchObject([
      { address: "0003:00412000", map_line: 4 },
    ]);
    expect(next.page.next_offset).toBeNull();

    const fromStart = schema.parse(
      await callStructured(client, operation, { ...args, address: "3:412000" }),
    ).normalized_result;
    expect(fromStart.page.observed_matches).toBe(1);
    expect(fromStart.rows).toMatchObject([{ address: "0003:00412000" }]);

    const detailed = schema.parse(
      await callStructured(client, operation, { path, collection: "segments" }),
    ).normalized_result;
    expect(detailed.tables).not.toHaveProperty("segment_summary");
    expect(detailed.page.status).toBe("complete");
    expect(detailed.rows).toMatchObject([
      { kind: "segment", address: "0001:0000", module: "UnitA", map_line: 6 },
    ]);
  },
);

fileInspectionTest(
  "keeps delimited MAP source pairs after malformed line numbers and coordinates",
  async ({ client }) => {
    const path = await createTestTempFile(
      "rea-delphi-lines-",
      "program.map",
      mapText,
    );
    const args = { path, collection: "lines", address: "0001:20", limit: 2 };
    const result = await runCli(path, [
      "--collection",
      "lines",
      "--address",
      args.address,
      "--limit",
      "2",
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = await callStructured(client, operation, args);
    expectCliMcpEvidenceParity(result.json, reply, path);
    expect(schema.parse(reply).normalized_result).toMatchObject({
      tables: {
        lines: {
          first_header_line: 15,
          malformed_rows: 2,
          first_malformed_line: 18,
        },
      },
      rows: [
        {
          kind: "line",
          address: "0001:0020",
          source_line: "0012",
          header_line: 15,
          map_line: 16,
        },
        {
          kind: "line",
          address: "0001:0020",
          source_line: "18",
          header_line: 15,
          map_line: 18,
        },
      ],
      source_tables: [
        {
          header_line: 15,
          module: "UnitA",
          source: "VDisk\\Sample project (local)\\UnitA.pas",
          section: ".text",
        },
      ],
      page: { status: "partial", observed_matches: 4, next_offset: 2 },
    });
    const next = schema.parse(
      await callStructured(client, operation, { ...args, offset: 2 }),
    ).normalized_result;
    expect(next.rows).toMatchObject([
      { address: "0001:0020", source_line: "20", map_line: 18 },
      { address: "0001:0020", source_line: "21", map_line: 19 },
    ]);
    expect(next.page).toMatchObject({
      status: "partial",
      observed_matches: 4,
      next_offset: null,
    });
  },
);

it("reports an absent publics table in an admitted MAP", async () => {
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
});

fileInspectionTest(
  "discovers Delphi MAP inspection from file contents",
  async ({ client }) => {
    for (const name of ["program.map", "symbols.txt"]) {
      const path = await createTestTempFile(
        "rea-delphi-map-discovery-",
        name,
        mapText,
      );
      const result = await cli.run({
        arguments: ["inspect-artifact", path, "--detail", "complete", "--json"],
        cwd: process.cwd(),
        environment,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const reply = await callStructured(client, "inspect_artifact", {
        path,
        detail: "complete",
      });
      const cliEvidence = parseEvidence(result.json);
      const evidence = parseEvidence(reply);
      const inspection = artifactInspectionResultSchema.parse(
        evidence.normalized_result,
      );
      const cliInspection = artifactInspectionResultSchema.parse(
        cliEvidence.normalized_result,
      );
      expect(cliEvidence.subject).toEqual(evidence.subject);
      expect(cliInspection.subject).toEqual(inspection.subject);
      expect(cliInspection.next_probes).toEqual(inspection.next_probes);
      expect(evidence.subject?.identity).toMatchObject({
        format: "delphi-map",
      });
      expect(inspection.subject.root_format).toBe("delphi-map");
      expect(inspection.next_probes).toContainEqual(
        expect.objectContaining({ operation, authority: "artifact-bytes" }),
      );

      const symbols = schema.parse(
        await callStructured(client, operation, {
          path,
          address: "A:FE",
        }),
      );
      expect(symbols.normalized_result.artifact.sha256).toBe(
        inspection.subject.root_sha256,
      );
    }

    const sourceMap = await createTestTempFile(
      "rea-source-map-discovery-",
      "app.js.map",
      '{"version":3,"sources":["app.ts"],"names":[],"mappings":""}',
    );
    const reply = await callStructured(client, "inspect_artifact", {
      path: sourceMap,
      detail: "complete",
    });
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(reply).normalized_result,
    );
    expect(inspection.subject.root_format).toBe("source-map");
    expect(
      inspection.next_probes.map((probe) => probe.operation),
    ).not.toContain(operation);
  },
);

fileInspectionTest(
  "reports unsupported MAP contents with the selected file identity",
  async ({ client }) => {
    for (const { name, bytes, failureKind } of [
      {
        name: "app.js.map",
        bytes: Buffer.from(
          '{"version":3,"sources":[],"names":[],"mappings":""}',
        ),
        failureKind: "unrecognized",
      },
      {
        name: "invalid-encoding.map",
        bytes: Buffer.from([0xff]),
        failureKind: "malformed",
      },
    ]) {
      const path = await createTestTempFile(
        "rea-delphi-target-failure-",
        name,
        bytes,
      );
      const expected = {
        code: "unsupported_target",
        category: "unsupported_target",
        retry_class: "never",
        retryable: false,
        details: {
          operation,
          path,
          format: "delphi-map",
          failure_kind: failureKind,
          partial_observation: {
            kind: "file-snapshot-hash",
            path,
            bytes: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        },
      };
      const result = await runCli(path);
      expect(result.exitCode).toBe(1);
      expect(result.json).toMatchObject(expected);
      const reply = await client.callTool({
        name: operation,
        arguments: { path },
      });
      expect(parseMcpToolError(reply).error).toMatchObject(expected);
    }
  },
);
