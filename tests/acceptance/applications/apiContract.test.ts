import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  connectLocalToolsMcp,
  lazyLocalToolsMcp,
} from "../../fixtures/localToolsMcp.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { parseEvidence, type Evidence } from "../../../src/domain/evidence.js";
import { evidenceBundleSchema } from "../../../src/domain/evidenceBundle.js";
import { apiContractSchema } from "../../../src/domain/apiContract/apiContract.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";

const sharedMcp = lazyLocalToolsMcp({
  REA_MCP_TOOL_FAMILIES: "application,session",
});

type McpCall = Awaited<ReturnType<typeof connectLocalToolsMcp>>["call"];
const fixture = new URL(
  "../../fixtures/openapi/petstore.json.txt",
  import.meta.url,
);
const petstoreOperationSelection = {
  kind: "api-contract",
  collection: "operations",
  methods: ["GET"],
  limit: 2,
} as const;

const asView = (response: Awaited<ReturnType<McpCall>>) => {
  expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
  return analysisViewResultSchema.parse(
    parseEvidence(response.structuredContent).normalized_result,
  );
};
const retained = (evidence: Evidence) => ({
  kind: "retained-evidence",
  evidence_id: evidence.evidence_id,
});

const inspectRetainedView = async (
  call: McpCall,
  source: ReturnType<typeof retained>,
  view: Record<string, unknown>,
) => asView(await call("inspect_analysis_view", { source, view }));

const checkRetainedPages = async (call: McpCall, parent: Evidence) => {
  const report = apiContractSchema.parse(parent.normalized_result);
  const rows = [];
  for (let offset = 0; offset < 19; offset += 5) {
    const page = await inspectRetainedView(call, retained(parent), {
      kind: "api-contract",
      collection: "operations",
      offset,
      limit: 5,
    });
    expect(page.kind).toBe("api-contract");
    if (page.kind !== "api-contract")
      throw new Error("Expected operation page");
    rows.push(...page.items);
    expect(page.source_coverage).toEqual(report.source_coverage);
    expect(page.coverage.exhausted).toBe(offset + 5 >= 19);
  }
  expect(rows).toEqual(report.operations);
  const selected = await inspectRetainedView(call, retained(parent), {
    kind: "api-contract",
    collection: "operations",
    paths: ["/pet/{petId}"],
    methods: ["GET"],
    fields: [],
  });
  expect(selected.kind).toBe("api-contract");
  if (selected.kind !== "api-contract")
    throw new Error("Expected selected page");
  expect(selected.items).toHaveLength(1);
  expect(Object.keys(selected.items[0]!).sort()).toEqual([
    "operation_id",
    "operation_key",
    "reason",
    "source_pointer",
    "state",
  ]);
  const wanted = report.operations.find(
    (row) => row.declared_id === "getPetById",
  )!;
  expect(selected.items[0]).toMatchObject({
    operation_id: wanted.operation_id,
    operation_key: wanted.operation_key,
    state: "declared",
  });
  for (const filter of [
    { operation_ids: [] },
    { methods: [] },
    { paths: [] },
    { declared_ids: [] },
  ]) {
    const empty = await inspectRetainedView(call, retained(parent), {
      kind: "api-contract",
      collection: "operations",
      ...filter,
    });
    expect(empty).toMatchObject({
      items: [],
      coverage: { total: 0, exhausted: true },
      source_coverage: report.source_coverage,
    });
  }
  const batch = await inspectRetainedView(call, retained(parent), {
    kind: "api-contract",
    collection: "operations",
    operation_keys: report.operations
      .slice(0, 2)
      .map((row) => row.operation_key),
  });
  expect(batch).toMatchObject({
    items: report.operations.slice(0, 2),
    coverage: { total: 2 },
  });
};

const checkCliPublication = async (
  cli: TestCli,
  context: {
    root: string;
    path: string;
    parent: Evidence;
    summary: unknown;
    selected: unknown;
  },
) => {
  const { root, path, parent, summary, selected } = context;
  const run = cli.run.bind(cli);
  const complete = await run({
    arguments: ["inspect-api-contract", path, "--json"],
  });
  expect(complete.exitCode, complete.stderr).toBe(0);
  expect(parseEvidence(complete.json)).toEqual({
    ...parent,
    caller_input_path: path,
  });
  const bundlePath = join(root, "contract.bundle.json");
  const receipt = await run({
    arguments: [
      "inspect-api-contract",
      path,
      "--detail",
      "summary",
      "--evidence_output",
      bundlePath,
      "--json",
    ],
  });
  expect(receipt.exitCode, receipt.stderr).toBe(0);
  expect(receipt.json).toMatchObject({
    summary: { ...parseEvidence(summary), caller_input_path: path },
  });
  const bundle = evidenceBundleSchema.parse(
    JSON.parse(await readFile(bundlePath, "utf8")),
  );
  expect(bundle.records).toEqual([{ ...parent, caller_input_path: path }]);
  const inline = await run({
    arguments: [
      "inspect-api-contract",
      path,
      "--detail",
      "summary",
      "--view",
      JSON.stringify(petstoreOperationSelection),
      "--evidence_output",
      join(root, "selected.bundle.json"),
      "--json",
    ],
  });
  expect(inline.exitCode, inline.stderr).toBe(0);
  expect(inline.json).toMatchObject({
    summary: { ...parseEvidence(selected), caller_input_path: path },
  });
  const viewInput = join(root, "retained-page.json");
  await writeFile(
    viewInput,
    JSON.stringify({
      source: {
        kind: "evidence-file",
        path: bundlePath,
        evidence_id: parent.evidence_id,
      },
      view: petstoreOperationSelection,
    }),
  );
  await rm(path);
  const fromBundle = await run({
    arguments: ["inspect-analysis-view", viewInput, "--json"],
  });
  expect(fromBundle.exitCode, fromBundle.stderr).toBe(0);
  expect(parseEvidence(fromBundle.json)).toEqual(parseEvidence(selected));
  const missingSink = await run({
    arguments: ["inspect-api-contract", path, "--detail", "summary", "--json"],
  });
  expect(missingSink.json).toMatchObject({ code: "invalid_request" });
  const invalidView = await run({
    arguments: [
      "inspect-api-contract",
      path,
      "--view",
      JSON.stringify(petstoreOperationSelection),
      "--json",
    ],
  });
  expect(invalidView.json).toMatchObject({ code: "invalid_request" });
};

cliTest(
  "imports the published OpenAPI document through public CLI/MCP with retained, selected and complete parity",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-public-api-contract-");
    const path = join(root, "openapi.json");
    const bytes = await readFile(fixture);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      "00441c05add60f28da55eb4563d3fb6bbda364ba8eb7b381e2e2c98613005c82",
    );
    await writeFile(path, bytes);
    const { client, call } = await sharedMcp();
    const schemas = await advertisedMcpToolSchemas(
      client,
      "inspect_api_contract",
    );
    expect(schemas.ajv.validate(schemas.canonicalInputSchema, { path })).toBe(
      true,
    );
    expect(
      schemas.ajv.validate(schemas.canonicalInputSchema, {
        path,
        view: {
          kind: "api-contract",
          collection: "operations",
          fields: ["not-a-field"],
        },
      }),
    ).toBe(false);
    const summary = await call("inspect_api_contract", { path });
    const summaryView = asView(summary);
    expect(summaryView).toMatchObject({
      kind: "summary",
      summary: { summary: { operation_slots: 19, declared: 19, unknown: 0 } },
    });
    expect(JSON.stringify(summary.structuredContent)).not.toContain(
      "getPetById",
    );
    const bundle = await call("get_evidence_bundle", { detail: "complete" });
    expect(bundle.isError).not.toBe(true);
    const records = z
      .object({ result: evidenceBundleSchema })
      .parse(bundle.structuredContent).result.records;
    const parent = records.find(
      (record) => record.evidence_id === summaryView.parent_evidence_id,
    )!;
    expect(parent).toBeDefined();
    expect(
      apiContractSchema.parse(parent.normalized_result).summary.declared,
    ).toBe(19);
    const full = await call("inspect_api_contract", {
      path,
      detail: "complete",
    });
    expect(parseEvidence(full.structuredContent)).toEqual(parent);
    const selected = await call("inspect_api_contract", {
      path,
      detail: "complete",
      view: petstoreOperationSelection,
    });
    expect(asView(selected)).toMatchObject({
      kind: "api-contract",
      items: [{ method: "GET" }, { method: "GET" }],
    });
    await rm(path);
    await checkRetainedPages(call, parent);
    await writeFile(path, bytes);
    await checkCliPublication(cli, {
      root,
      path,
      parent,
      summary: summary.structuredContent,
      selected: selected.structuredContent,
    });
    expect((await readFile(fixture)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "honors the API retained-facts allowance through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-public-api-fact-budget-");
    const { client, call } = await sharedMcp();
    const schemas = await advertisedMcpToolSchemas(
      client,
      "inspect_api_contract",
    );
    const raised = 33_554_433;
    const fixtures = [
      {
        name: "openapi.json",
        format: "openapi-json",
        text: JSON.stringify({
          openapi: "3.0.3",
          info: { title: "Notes", version: "1" },
          paths: { "/notes": { get: {} } },
        }),
      },
      {
        name: "schema.graphql",
        format: "graphql-sdl",
        text: "type Query { ping: String }",
      },
    ];

    for (const { name, format, text } of fixtures) {
      const path = join(root, name);
      await writeFile(path, text);
      const input = { path, format, detail: "complete" } as const;
      const arguments_ = [
        "inspect-api-contract",
        path,
        "--contract-format",
        format,
        "--detail",
        "complete",
        "--json",
      ];
      expect(
        schemas.ajv.validate(schemas.inputSchema, {
          ...input,
          max_fact_bytes: raised,
        }),
      ).toBe(true);
      expect(
        schemas.ajv.validate(schemas.inputSchema, {
          ...input,
          max_fact_bytes: 134_217_729,
        }),
      ).toBe(false);
      const refused = await cli.run({
        arguments: [...arguments_, "--max-fact-bytes", "1"],
      });
      expect(refused.exitCode, refused.stderr).toBe(1);
      const mcpFailure = parseMcpToolError(
        await call("inspect_api_contract", { ...input, max_fact_bytes: 1 }),
      ).error;
      for (const failure of [refused.json, mcpFailure]) {
        expect(failure).toMatchObject({
          code: "resource_constraint",
          details: {
            limit: {
              parameter: "max_fact_bytes",
              effective_value: 1,
              default_value: 33_554_432,
              maximum: 134_217_728,
              applies_at: "next_call",
            },
          },
        });
        expect(failure).not.toHaveProperty("details.limit.required_value");
      }
      expect(refused.json).toHaveProperty(
        "details.limit.cli_flag",
        "--max-fact-bytes",
      );
      const omitted = await call("inspect_api_contract", input);
      expect(omitted.isError).not.toBe(true);
      const original = parseEvidence(omitted.structuredContent);
      expect(original.parameters).not.toHaveProperty("max_fact_bytes");
      const retried = await cli.run({
        arguments: [...arguments_, "--max-fact-bytes", String(raised)],
      });
      expect(retried.exitCode, retried.stderr).toBe(0);
      const mcpRetried = await call("inspect_api_contract", {
        ...input,
        max_fact_bytes: raised,
      });
      expect(mcpRetried.isError).not.toBe(true);
      for (const evidence of [
        parseEvidence(retried.json),
        parseEvidence(mcpRetried.structuredContent),
      ]) {
        expect(evidence.parameters).toHaveProperty("max_fact_bytes", raised);
        expect(evidence.normalized_result).toEqual(original.normalized_result);
      }
    }
  },
);

cliTest(
  "lists operations and responses from same-document references through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-path-item-reference-");
    const path = join(root, "contract.json");
    await writeFile(
      path,
      JSON.stringify({
        openapi: "3.1.0",
        info: { title: "Fixture", version: "1" },
        paths: {
          "/direct": {
            get: {
              operationId: "direct",
              responses: { "200": { $ref: "#/components/responses/Ok" } },
            },
          },
          "/shared": { $ref: "#/components/pathItems/Shared" },
        },
        components: {
          responses: {
            Ok: { description: "All good" },
            Error: { description: "Failed" },
          },
          pathItems: {
            Shared: {
              get: {
                operationId: "readShared",
                responses: {
                  default: { $ref: "#/components/responses/Error" },
                },
              },
              post: { operationId: "createShared" },
            },
          },
        },
      }),
    );
    const { call } = await sharedMcp();
    const complete = await call("inspect_api_contract", {
      path,
      detail: "complete",
    });
    expect(complete.isError, JSON.stringify(complete.content)).not.toBe(true);
    const parent = parseEvidence(complete.structuredContent);
    const report = apiContractSchema.parse(parent.normalized_result);
    expect(
      report.operations.map(({ path, method, source_pointer }) => [
        path,
        method,
        source_pointer,
      ]),
    ).toEqual([
      ["/direct", "GET", "/paths/~1direct/get"],
      ["/shared", "GET", "/components/pathItems/Shared/get"],
      ["/shared", "POST", "/components/pathItems/Shared/post"],
    ]);
    expect(report.summary).toMatchObject({
      declared: 3,
      unresolved_path_items: 0,
      response_references: 2,
    });
    expect(
      report.response_references?.map(
        ({ path, status, target_pointer, description }) => [
          path,
          status,
          target_pointer,
          description,
        ],
      ),
    ).toEqual([
      ["/direct", "200", "/components/responses/Ok", "All good"],
      ["/shared", "default", "/components/responses/Error", "Failed"],
    ]);
    const referencePage = await inspectRetainedView(call, retained(parent), {
      kind: "api-contract",
      collection: "path-item-references",
    });
    expect(referencePage).toMatchObject({
      items: [
        {
          state: "resolved",
          source_pointer: "/paths/~1shared/$ref",
          target_pointer: "/components/pathItems/Shared",
        },
      ],
    });
    expect(
      await inspectRetainedView(call, retained(parent), {
        kind: "api-contract",
        collection: "path-item-references",
        states: ["unresolved", "malformed"],
      }),
    ).toMatchObject({ items: [], coverage: { total: 0, exhausted: true } });
    const responsePage = await inspectRetainedView(call, retained(parent), {
      kind: "api-contract",
      collection: "response-references",
      statuses: ["default"],
    });
    expect(responsePage).toMatchObject({
      items: [
        {
          path: "/shared",
          method: "GET",
          status: "default",
          state: "resolved",
          source_pointer:
            "/components/pathItems/Shared/get/responses/default/$ref",
          target_pointer: "/components/responses/Error",
          description: "Failed",
        },
      ],
      coverage: { total: 1, exhausted: true },
    });
    const cliResult = await cli.run({
      arguments: ["inspect-api-contract", path, "--json"],
    });
    expect(cliResult.exitCode, cliResult.stderr).toBe(0);
    expect(parseEvidence(cliResult.json)).toEqual({
      ...parent,
      caller_input_path: path,
    });
  },
);

cliTest(
  "keeps unresolved references, malformed siblings and partial coverage offline",
  async ({ cli }) => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests++;
      response.end("{}");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    onTestFinished(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((error) =>
            error === undefined ? resolve() : reject(error),
          ),
        ),
    );
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Expected loopback listener");
    const reference = `http://127.0.0.1:${address.port}/never-requested.json`;
    const root = await createTestTempDirectory("rea-partial-api-contract-");
    const path = join(root, "partial.json");
    const value = JSON.parse((await readFile(fixture)).toString("utf8"));
    value.paths["/remote"] = { $ref: reference };
    value.paths["/pet"].$ref = "#/paths/~1pet";
    value.paths["/broken"] = { get: null };
    value.servers = [{ url: reference }];
    const bytes = JSON.stringify(value);
    await writeFile(path, bytes);
    const { call } = await sharedMcp();
    const complete = await call("inspect_api_contract", {
      path,
      detail: "complete",
    });
    expect(complete.isError).not.toBe(true);
    const parent = parseEvidence(complete.structuredContent);
    const report = apiContractSchema.parse(parent.normalized_result);
    expect(report.summary).toEqual({
      operation_slots: 20,
      declared: 17,
      unknown: 3,
      unresolved_path_items: 2,
      response_references: 0,
      diagnostics: 1,
    });
    const source = retained(parent);
    const refs = await inspectRetainedView(call, source, {
      kind: "api-contract",
      collection: "path-item-references",
      limit: 64,
    });
    expect(refs).toMatchObject({
      items: [{ reference: "#/paths/~1pet" }, { reference }],
      coverage: { exhausted: true },
      source_coverage: { status: "partial" },
    });
    for (const fields of [[], ["reference"]]) {
      const narrow = await inspectRetainedView(call, source, {
        kind: "api-contract",
        collection: "path-item-references",
        fields,
      });
      expect(narrow).toMatchObject({
        items: report.path_item_references.map(({ reference_id, reason }) => ({
          reference_id,
          reason,
        })),
      });
    }
    const diagnostics = await inspectRetainedView(call, source, {
      kind: "api-contract",
      collection: "diagnostics",
      codes: ["invalid-operation"],
    });
    expect(diagnostics).toMatchObject({
      items: [
        { code: "invalid-operation", source_pointer: "/paths/~1broken/get" },
      ],
      source_coverage: { status: "partial" },
    });
    const unknown = asView(
      await call("inspect_api_contract", {
        path,
        view: {
          kind: "api-contract",
          collection: "operations",
          states: ["unknown"],
        },
      }),
    );
    expect(unknown).toMatchObject({
      coverage: { total: 3 },
      source_coverage: { status: "partial" },
    });
    const run = cli.run.bind(cli);
    const cliResult = await run({
      arguments: ["inspect-api-contract", path, "--json"],
    });
    expect(cliResult.exitCode, cliResult.stderr).toBe(0);
    expect(parseEvidence(cliResult.json)).toEqual({
      ...parent,
      caller_input_path: path,
    });
    const unsupported = join(root, "unsupported.json");
    await writeFile(unsupported, JSON.stringify({ ...value, openapi: "2.0" }));
    const refused = parseMcpToolError(
      await call("inspect_api_contract", { path: unsupported }),
    );
    expect(refused.error.code).toBe("unsupported_target");
    expect(refused.error.details?.partial_observation).toMatchObject({
      kind: "file-snapshot-hash",
      path: unsupported,
    });
    expect(requests).toBe(0);
    expect(await readFile(path, "utf8")).toBe(bytes);
  },
);

cliTest(
  "preserves verified failure identity without exposing malformed JSON source through CLI/MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-invalid-api-contract-");
    const path = join(root, "malformed.json");
    const bytes = '{"$ref":"https://u:p@h","":NaN}';
    await writeFile(path, bytes);
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "application",
    });
    const response = await call("inspect_api_contract", { path });
    const error = parseMcpToolError(response);
    const snapshot = {
      kind: "file-snapshot-hash",
      path,
      bytes: Buffer.byteLength(bytes),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    expect(error.error).toMatchObject({
      code: "invalid_request",
      details: { partial_observation: snapshot },
    });
    expect(JSON.stringify(response)).not.toContain("u:p@h");
    const run = cli.run.bind(cli);
    const result = await run({
      arguments: ["inspect-api-contract", path, "--json"],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.json).toMatchObject({
      code: "invalid_request",
      details: { partial_observation: snapshot },
    });
    expect(result.stdout + result.stderr).not.toContain("u:p@h");
    expect(await readFile(path, "utf8")).toBe(bytes);
  },
);

cliTest(
  "projects API contract format recovery through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-api-contract-format-");
    const path = join(root, "contract.yaml");
    await writeFile(
      path,
      "openapi: 3.1.0\ninfo: { title: Notes, version: '1' }\n",
    );
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "application",
    });
    const error = parseMcpToolError(
      await call("inspect_api_contract", { path }),
    );
    const recovery = {
      code: "invalid_request",
      details: { related_parameters: ["format"] },
      remediation: { action: expect.stringContaining("openapi-yaml") },
    };
    expect(error.error).toMatchObject(recovery);
    const run = await cli.run({
      arguments: ["inspect-api-contract", path, "--json"],
    });
    expect(run.exitCode).toBe(1);
    expect(run.json).toMatchObject({
      ...recovery,
      details: {
        ...recovery.details,
        related_cli_flags: { format: "--contract-format" },
      },
    });
  },
);

it("reports only the invalid field when format is omitted through MCP", async () => {
  const { call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: "application",
  });
  const response = await call("inspect_api_contract", {
    path: fileURLToPath(fixture),
    detail: "bogus",
  });
  expect(parseMcpToolError(response).error.details?.issues).toEqual([
    {
      path: ["detail"],
      reason: "invalid_value",
      expected: ["summary", "complete"],
    },
  ]);
});

it("pages an oversized retained OpenAPI row without losing its identity", async () => {
  const root = await createTestTempDirectory("rea-openapi-large-row-");
  const path = join(root, "openapi.json");
  const oversizedId = "é".repeat(600_000);
  await writeFile(
    path,
    JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Large row", version: "1" },
      paths: {
        "/a-before": { get: { operationId: "before" } },
        "/m-oversized": { get: { operationId: oversizedId } },
        "/z-after": { get: { operationId: "after" } },
      },
    }),
  );
  const { call } = await sharedMcp();
  const summary = asView(
    await call("inspect_api_contract", { path, detail: "summary" }),
  );
  const bundle = await call("get_evidence_bundle", { detail: "complete" });
  expect(bundle.isError).not.toBe(true);
  const records = z
    .object({ result: evidenceBundleSchema })
    .parse(bundle.structuredContent).result.records;
  const parent = records.find(
    (record) => record.evidence_id === summary.parent_evidence_id,
  );
  if (parent === undefined) throw new Error("Missing retained parent");
  const report = apiContractSchema.parse(parent.normalized_result);
  await rm(path);
  for (const offset of [0, 1, 2] as const) {
    const page = await inspectRetainedView(call, retained(parent), {
      kind: "api-contract",
      collection: "operations",
      methods: ["GET"],
      fields: ["declared_id"],
      offset,
      limit: 3,
    });
    if (page.kind !== "api-contract")
      throw new Error("Expected an OpenAPI page");
    const wanted = report.operations[offset];
    if (wanted === undefined) throw new Error("Missing operation");
    expect(page.items).toEqual([
      {
        operation_id: wanted.operation_id,
        operation_key: wanted.operation_key,
        source_pointer: wanted.source_pointer,
        state: wanted.state,
        reason: wanted.reason,
        declared_id: wanted.declared_id,
      },
    ]);
    expect(page.coverage).toMatchObject({
      total: 3,
      next_offset: offset === 2 ? null : offset + 1,
    });
    expect(page.source_coverage).toEqual(report.source_coverage);
    const bytes = Buffer.byteLength(JSON.stringify(page));
    if (offset === 1) expect(bytes).toBeGreaterThan(1024 * 1024);
    else expect(bytes).toBeLessThanOrEqual(1024 * 1024);
  }
});
