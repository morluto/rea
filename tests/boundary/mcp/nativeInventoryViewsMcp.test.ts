import type { CallToolResult } from "@modelcontextprotocol/server";
import { join } from "node:path";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import {
  canonicalOutputSchema,
  withCanonicalOutputSchema,
} from "../../fixtures/canonicalOutputSchema.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { createAnalysisExecution } from "../../../src/ports/AnalysisProvider.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { inspectAnalysisViewInputSchema } from "../../../src/domain/analysisView/analysisViewRequest.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { NATIVE_INVENTORY_OPERATIONS } from "../../../src/domain/native/nativeOperations.js";
import { ok } from "../../../src/domain/result.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { createServer } from "../../../src/server/createServer.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { connectGhidraMcp } from "./ghidraMcpHarness.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

const procedureRows = [
  {
    address: "0x1000",
    value: "first",
    procedure: { external: false, thunk: false, thunk_target: null },
  },
  {
    address: "0x2000",
    value: "second",
    procedure: { external: false, thunk: false, thunk_target: null },
  },
];
const searchProcedureRows = [
  {
    address: "0x80003100",
    value: "FUN_80003100",
    procedure: { external: false, thunk: false, thunk_target: null },
    symbol: {
      primary: true,
      dynamic: false,
      external: false,
      type: "function",
      source: "default",
    },
  },
  {
    address: "0x80003130",
    value: "__start",
    procedure: { external: false, thunk: false, thunk_target: null },
    symbol: {
      primary: true,
      dynamic: false,
      external: false,
      type: "function",
      source: "user_defined",
    },
  },
];
const stringRows = [
  {
    address: "0x3000",
    value: "hello",
    string: {
      encoding: "utf-8",
      termination: "present_or_not_required",
      byte_length: 6,
    },
  },
];
const nameRows = [
  {
    address: "0x1000",
    value: "first",
    symbol: {
      primary: true,
      dynamic: false,
      external: false,
      type: "function",
      source: "analysis",
    },
  },
];

it("shares complete/summary source identity and advertised contracts across all five inventory tools", async () => {
  const harness = await connectGhidraMcp(
    "native-inventory-views",
    (operation) => {
      if (operation === "search_procedures")
        return Promise.resolve(ok(searchProcedureRows));
      if (operation === "search_strings")
        return Promise.resolve(ok(stringRows));
      const result =
        operation === "list_names"
          ? nameRows
          : operation.endsWith("strings")
            ? stringRows
            : procedureRows;
      return Promise.resolve(ok(result));
    },
  );
  onTestFinished(() => harness.close());
  const tools = (await harness.mcp.listTools()).tools;
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const viewTool = tools.find((tool) => tool.name === "inspect_analysis_view");
  if (viewTool === undefined) throw new Error("Missing view schema");
  const viewInputSchema: Record<string, unknown> = viewTool.inputSchema;
  const viewOutputSchema: Record<string, unknown> = canonicalOutputSchema(
    viewTool.name,
  );
  expect(ajv.validateSchema(viewInputSchema)).toBe(true);
  expect(ajv.validateSchema(viewOutputSchema)).toBe(true);
  for (const operation of NATIVE_INVENTORY_OPERATIONS) {
    const contract = toolContract(operation);
    const advertised = tools.find((tool) => tool.name === operation);
    if (advertised === undefined) throw new Error("Missing operation schema");
    const inputSchema: Record<string, unknown> = advertised.inputSchema;
    const outputSchema: Record<string, unknown> = canonicalOutputSchema(
      advertised.name,
    );
    expect(ajv.validateSchema(inputSchema)).toBe(true);
    expect(ajv.validateSchema(outputSchema)).toBe(true);
    const parameters = operation.startsWith("search_")
      ? { pattern: ".", mode: "regex" }
      : {};
    const completeReply = await harness.mcp.callTool(
      { name: operation, arguments: parameters },
      { toolDefinition: withCanonicalOutputSchema(advertised) },
    );
    if (completeReply.isError) throw new Error(JSON.stringify(completeReply));
    const complete = parseEvidence(
      contract.outputSchema.parse(completeReply.structuredContent),
    );
    if (!Array.isArray(complete.normalized_result))
      throw new Error("Expected complete row array");
    expect(complete.normalized_result.length).toBeGreaterThan(0);
    if (operation === "search_procedures")
      expect(complete.normalized_result).toEqual(searchProcedureRows);
    if (operation === "search_strings")
      expect(complete.normalized_result).toEqual(stringRows);
    expect(complete.parameters).not.toHaveProperty("detail");
    const summaryReply = await harness.mcp.callTool(
      { name: operation, arguments: { ...parameters, detail: "summary" } },
      { toolDefinition: withCanonicalOutputSchema(advertised) },
    );
    if (summaryReply.isError) throw new Error(JSON.stringify(summaryReply));
    const summary = parseEvidence(
      contract.outputSchema.parse(summaryReply.structuredContent),
    );
    expect(summary).toMatchObject({
      operation: "inspect_analysis_view",
      evidence_links: [complete.evidence_id],
      normalized_result: {
        parent_evidence_id: complete.evidence_id,
        source_provider: complete.provider,
        source_analysis_profile_digest:
          complete.analysis_profile?.digest ?? null,
        source_parameters: complete.parameters,
        summary: {
          row_count: (complete.normalized_result as unknown[]).length,
          discovery_coverage: "unknown",
        },
      },
    });
    expect(summary.limitations).toEqual(
      expect.arrayContaining(complete.limitations),
    );
    expect(harness.session.evidenceById(complete.evidence_id)).toEqual(
      complete,
    );
    const allRows = [];
    for (
      let offset = 0;
      offset < (complete.normalized_result as unknown[]).length;
      offset++
    ) {
      const pageReply = await harness.mcp.callTool(
        {
          name: "inspect_analysis_view",
          arguments: {
            source: {
              kind: "retained-evidence",
              evidence_id: complete.evidence_id,
            },
            view: { kind: "native-inventory", offset, limit: 1 },
          },
        },
        { toolDefinition: withCanonicalOutputSchema(viewTool) },
      );
      if (pageReply.isError) throw new Error(JSON.stringify(pageReply));
      const page = toolContract("inspect_analysis_view").outputSchema.parse(
        pageReply.structuredContent,
      ).normalized_result;
      if (page.kind !== "native-inventory")
        throw new Error("Expected inventory page");
      expect(page.rows[0]?.source_index).toBe(offset);
      allRows.push(...page.rows.map((row) => row.record));
    }
    expect(allRows).toEqual(complete.normalized_result);
  }
  expect(
    harness.calls.filter((name) =>
      NATIVE_INVENTORY_OPERATIONS.some((operation) => operation === name),
    ),
  ).toHaveLength(10);
});

it("pages matched aliases through compact MCP schemas and imported Evidence", async () => {
  const aliases = ["secondary-two", "secondary-one", "secondary-🧪"];
  const first = searchProcedureRows[0]!;
  const original = [
    first,
    { ...first, value: "same_address", matched_aliases: aliases },
  ];
  const harness = await connectGhidraMcp(
    "native-alias-pages",
    () => Promise.resolve(ok(original)),
    { environment: { REA_MCP_INPUT_SCHEMA_PROFILE: "compact" } },
  );
  const producer = (await harness.mcp.listTools()).tools.find(
    (tool) => tool.name === "search_procedures",
  );
  expect(producer?.description).toContain(
    'view {kind:"native-inventory-aliases",source_index:0,offset:0,limit:32}',
  );
  onTestFinished(() => harness.close());
  const parentReply = await harness.mcp.callTool({
    name: "search_procedures",
    arguments: { pattern: ".", mode: "regex" },
  });
  const parent = parseEvidence(parentReply.structuredContent);
  const schemas = await advertisedMcpToolSchemas(
    harness.mcp,
    "inspect_analysis_view",
  );
  const page = async (sourceIndex: number, offset: number) => {
    const input = {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: {
        kind: "native-inventory-aliases",
        source_index: sourceIndex,
        offset,
        limit: 2,
      },
    };
    expect(schemas.ajv.validate(schemas.inputSchema, input)).toBe(true);
    const reply = await harness.mcp.callTool({
      name: "inspect_analysis_view",
      arguments: input,
    });
    expect(
      schemas.ajv.validate(schemas.outputSchema, reply.structuredContent),
      JSON.stringify(schemas.ajv.errors),
    ).toBe(true);
    return parseEvidence(reply.structuredContent);
  };
  const initial = await page(1, 0);
  expect(initial).toMatchObject({
    evidence_links: [parent.evidence_id],
    normalized_result: {
      procedure: {
        address: first.address,
        value: "same_address",
        source_index: 1,
      },
      items: {
        state: "recorded",
        aliases: [
          { alias_index: 0, name: aliases[0] },
          { alias_index: 1, name: aliases[1] },
        ],
      },
      coverage: { total: 3, next_offset: 2 },
    },
  });
  const view = toolContract("inspect_analysis_view").outputSchema.parse(
    initial,
  ).normalized_result;
  if (
    view.kind !== "native-inventory-aliases" ||
    view.coverage?.next_offset == null
  )
    throw new Error("Missing alias continuation");
  expect(
    (await page(1, view.coverage.next_offset)).normalized_result,
  ).toMatchObject({
    items: { aliases: [{ alias_index: 2, name: aliases[2] }] },
    coverage: { total: 3, exhausted: true, next_offset: null },
  });
  expect((await page(0, 0)).normalized_result).toMatchObject({
    items: { state: "not-recorded", aliases: null },
    coverage: null,
  });
  const directory = await createTestTempDirectory("rea-alias-roundtrip-");
  const bundle = join(directory, "evidence.json");
  const exported = await harness.mcp.callTool({
    name: "export_evidence_bundle",
    arguments: { path: bundle },
  });
  expect(exported.isError).not.toBe(true);
  const restored = await createApplicationMcpHarness({
    session: createTestBinarySession(() => {
      throw new Error("Imported alias paging must not start a provider");
    }),
    serverOptions: { environment: { REA_MCP_INPUT_SCHEMA_PROFILE: "compact" } },
  });
  const imported = await restored.client.callTool({
    name: "import_evidence_bundle",
    arguments: { path: bundle },
  });
  expect(imported.isError).not.toBe(true);
  const replay = await restored.client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: {
        kind: "native-inventory-aliases",
        source_index: 1,
        offset: 2,
        limit: 2,
      },
    },
  });
  expect(replay.isError).not.toBe(true);
  expect(
    schemas.ajv.validate(schemas.outputSchema, replay.structuredContent),
  ).toBe(true);
  expect(parseEvidence(replay.structuredContent).normalized_result).toEqual(
    (await page(1, 2)).normalized_result,
  );
  expect(
    harness.calls.filter((operation) => operation === "search_procedures"),
  ).toHaveLength(1);
});

it.each(["off", "compact"] as const)(
  "continues a byte-limited alias page at the first omitted name (%s)",
  async (profile) => {
    const names = [
      "duplicate",
      "\u0001".repeat(100_000),
      "尾".repeat(200_000),
      "duplicate",
    ];
    const row = searchProcedureRows[0]!;
    const harness = await connectGhidraMcp(
      "native-alias-budget",
      async () => ok([{ ...row, matched_aliases: names }]),
      {
        environment: { REA_MCP_OUTPUT_SCHEMA_PROFILE: profile },
        schemaValidator: createMcpSchemaValidation(),
      },
    );
    onTestFinished(() => harness.close());
    const summary = await harness.mcp.callTool({
      name: "search_procedures",
      arguments: { pattern: ".", mode: "regex", detail: "summary" },
    });
    const { parent_evidence_id: id } = z
      .object({ parent_evidence_id: z.string() })
      .parse(parseEvidence(summary.structuredContent).normalized_result);
    const read = async (offset: number) => {
      const reply = await harness.mcp.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: { kind: "retained-evidence", evidence_id: id },
          view: {
            kind: "native-inventory-aliases",
            source_index: 0,
            offset,
            limit: names.length,
          },
        },
      });
      if (reply.isError) throw new Error(parseMcpToolError(reply).error.code);
      const page = toolContract("inspect_analysis_view").outputSchema.parse(
        reply.structuredContent,
      );
      expect(page.evidence_links).toEqual([id]);
      const value = page.normalized_result;
      if (
        value.kind !== "native-inventory-aliases" ||
        value.items.state !== "recorded"
      )
        throw new Error("Missing alias page");
      expect(value.procedure).toEqual({
        address: row.address,
        value: row.value,
        source_index: 0,
      });
      return value;
    };
    const first = await read(0);
    expect(first.coverage).toMatchObject({
      total: 4,
      examined: 2,
      exhausted: false,
      next_offset: 2,
    });
    if (first.coverage?.next_offset == null)
      throw new Error("Missing alias continuation");
    const second = await read(first.coverage.next_offset);
    expect(second.coverage).toMatchObject({
      total: 4,
      examined: 2,
      exhausted: true,
      next_offset: null,
    });
    expect([first, second].flatMap((page) => page.items.aliases)).toEqual(
      names.map((name, alias_index) => ({ name, alias_index })),
    );
    expect(
      harness.calls.filter((name) => name === "search_procedures"),
    ).toHaveLength(1);
  },
);

const inventoryContinuation = (reply: CallToolResult) => {
  const { error } = parseMcpToolError(reply);
  expect(error.code).toBe("resource_constraint");
  return z
    .object({
      reported_limits: z.object({
        boundary: z.literal("mcp-response"),
        continuation: z.object({
          name: z.literal("inspect_analysis_view"),
          arguments: inspectAnalysisViewInputSchema,
        }),
      }),
    })
    .parse(error.details).reported_limits.continuation;
};

it.each(["complete search", "selected row"] as const)(
  "recovers an oversized %s by paging the original procedure's aliases",
  async (origin) => {
    const row = searchProcedureRows[1]!;
    const names = Array.from(
      { length: 599 },
      (_, i) => `alias_${i}_${"x".repeat(160)}`,
    );
    const large = { ...row, matched_aliases: names };
    const selected = origin === "selected row";
    const rows = selected ? [searchProcedureRows[0]!, large] : [large];
    const harness = await connectGhidraMcp(
      "native-alias-overflow",
      async () => ok(rows),
      { delivery: createToolResultDelivery(64 * 1024) },
    );
    onTestFinished(() => harness.close());
    const searched = await harness.mcp.callTool({
      name: "search_procedures",
      arguments: {
        pattern: ".",
        mode: "regex",
        detail: selected ? "summary" : "complete",
      },
    });
    const overflow = selected
      ? await harness.mcp.callTool({
          name: "inspect_analysis_view",
          arguments: {
            source: {
              kind: "retained-evidence",
              evidence_id: z
                .object({ parent_evidence_id: z.string() })
                .parse(
                  parseEvidence(searched.structuredContent).normalized_result,
                ).parent_evidence_id,
            },
            view: {
              kind: "native-inventory",
              fields: ["matched_aliases"],
              offset: 1,
              limit: 1,
            },
          },
        })
      : searched;
    const continuation = inventoryContinuation(overflow);
    const source_index = selected ? 1 : 0;
    expect(continuation.arguments.view).toMatchObject({
      kind: "native-inventory-aliases",
      source_index,
      offset: 0,
    });
    const reply = await harness.mcp.callTool(continuation);
    const page = toolContract("inspect_analysis_view").outputSchema.parse(
      reply.structuredContent,
    ).normalized_result;
    if (
      page.kind !== "native-inventory-aliases" ||
      page.items.state !== "recorded"
    )
      throw new Error("Expected recorded procedure aliases");
    expect(page.procedure).toEqual({
      source_index,
      address: row.address,
      value: row.value,
    });
    expect(page.coverage).toMatchObject({
      total: names.length,
      next_offset: page.items.aliases.length,
      exhausted: false,
    });
    expect(page.items.aliases.length).toBeGreaterThan(0);
    expect(page.items.aliases).toEqual(
      names
        .slice(0, page.items.aliases.length)
        .map((name, alias_index) => ({ name, alias_index })),
    );
    expect(harness.calls).toEqual(["search_procedures"]);
  },
);

it("summarizes an inventory above the inline bound when detail is omitted, and recovers a requested complete one through a retained page", async () => {
  const items = Array.from({ length: 1000 }, (_, index) => ({
    address: `0x${(0x1000 + index * 0x2000).toString(16)}`,
    value: "x".repeat(7000),
    string: {
      encoding: "utf-8",
      termination: "present_or_not_required",
      byte_length: 7001,
    },
  }));
  const harness = await connectGhidraMcp(
    "native-inventory-capacity",
    () => Promise.resolve(ok(items)),
    { testDelivery: "budgeted" },
  );
  onTestFinished(() => harness.close());
  const omitted = await harness.mcp.callTool({
    name: "list_strings",
    arguments: {},
  });
  if (omitted.isError) throw new Error(JSON.stringify(omitted));
  const sized = parseEvidence(budgetedSummaryOf(omitted));
  expect(sized).toMatchObject({
    operation: "inspect_analysis_view",
    normalized_result: { kind: "summary", summary: { row_count: 1000 } },
  });
  const complete = await harness.mcp.callTool({
    name: "list_strings",
    arguments: { detail: "complete" },
  });
  const continuation = inventoryContinuation(complete);
  const pageReply = await harness.mcp.callTool(continuation);
  if (pageReply.isError) throw new Error(JSON.stringify(pageReply));
  const page = toolContract("inspect_analysis_view").outputSchema.parse(
    pageReply.structuredContent,
  ).normalized_result;
  if (page.kind !== "native-inventory")
    throw new Error("Expected inventory page");
  expect(page.rows.map((row) => row.record)).toEqual(items.slice(0, 64));
  expect(page.coverage).toMatchObject({ total: 1000, next_offset: 64 });
  expect(harness.calls).toEqual(["list_strings", "list_strings"]);
  const summaryReply = await harness.mcp.callTool({
    name: "list_strings",
    arguments: { detail: "summary" },
  });
  if (summaryReply.isError) throw new Error(JSON.stringify(summaryReply));
  expect(
    parseEvidence(summaryReply.structuredContent).normalized_result,
  ).toMatchObject({ summary: { row_count: 1000 } });
});

it("inlines a small inventory, summarizes a large one, and keeps it complete when no paged summary is available", async () => {
  const rows = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      address: `0x${(0x1000 + index * 0x10).toString(16)}`,
      value: `procedure_${String(index).padStart(4, "0")}`,
      procedure: { external: false, thunk: false, thunk_target: null },
    }));
  let result = rows(2);
  const harness = await connectGhidraMcp(
    "native-inventory-size-aware",
    () => Promise.resolve(ok(result)),
    { testDelivery: "budgeted" },
  );
  onTestFinished(() => harness.close());
  const small = await harness.mcp.callTool({
    name: "list_procedures",
    arguments: {},
  });
  if (small.isError) throw new Error(JSON.stringify(small));
  expect(parseEvidence(small.structuredContent)).toMatchObject({
    operation: "list_procedures",
    normalized_result: result,
  });
  result = rows(600);
  const large = await harness.mcp.callTool({
    name: "list_procedures",
    arguments: {},
  });
  if (large.isError) throw new Error(JSON.stringify(large));
  const summary = parseEvidence(budgetedSummaryOf(large));
  expect(summary).toMatchObject({
    operation: "inspect_analysis_view",
    normalized_result: { kind: "summary", summary: { row_count: 600 } },
  });
  const forced = await harness.mcp.callTool({
    name: "list_procedures",
    arguments: { detail: "complete" },
  });
  if (forced.isError) throw new Error(JSON.stringify(forced));
  expect(parseEvidence(forced.structuredContent)).toMatchObject({
    operation: "list_procedures",
    normalized_result: result,
  });

  const unpaged = await connectGhidraMcp(
    "native-inventory-size-aware-unpaged",
    () => Promise.resolve(ok(rows(600))),
    {
      environment: { REA_MCP_TOOL_FAMILIES: "session,direct,enhanced" },
      testDelivery: "budgeted",
    },
  );
  onTestFinished(() => unpaged.close());
  const unpagedReply = await unpaged.mcp.callTool({
    name: "list_procedures",
    arguments: {},
  });
  if (unpagedReply.isError) throw new Error(JSON.stringify(unpagedReply));
  expect(parseEvidence(unpagedReply.structuredContent)).toMatchObject({
    operation: "list_procedures",
  });

  const server = createServer({
    kind: "fixed",
    analysis: {
      execute: async () =>
        ok(
          createAnalysisExecution(rows(600), {
            id: "fixture",
            name: "Fixture",
            version: "1",
          }),
        ),
    },
  });
  const client = await linkFixtureClient(server, {
    name: "unretained-size-aware",
    version: "1",
  });
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  const unretained = await client.callTool({
    name: "list_procedures",
    arguments: {},
  });
  if (unretained.isError) throw new Error(JSON.stringify(unretained));
  expect(parseEvidence(unretained.structuredContent)).toMatchObject({
    operation: "list_procedures",
  });
});

it("inlines small xrefs, summarizes large ones and pages them through native-observation", async () => {
  const addresses = (count: number) =>
    Array.from(
      { length: count },
      (_, index) => `0x${(0x401000 + index * 4).toString(16)}`,
    );
  let result = addresses(2);
  const harness = await connectGhidraMcp(
    "xrefs-agent-budget",
    () => Promise.resolve(ok(result)),
    { testDelivery: "budgeted" },
  );
  onTestFinished(() => harness.close());
  const small = await harness.mcp.callTool({
    name: "xrefs",
    arguments: { address: "0x400000" },
  });
  if (small.isError) throw new Error(JSON.stringify(small));
  expect(parseEvidence(small.structuredContent)).toMatchObject({
    operation: "xrefs",
    normalized_result: result,
  });
  result = addresses(4000);
  const large = await harness.mcp.callTool({
    name: "xrefs",
    arguments: { address: "0x400000" },
  });
  if (large.isError) throw new Error(JSON.stringify(large));
  const summary = parseEvidence(budgetedSummaryOf(large));
  expect(summary).toMatchObject({
    operation: "inspect_analysis_view",
    normalized_result: { kind: "summary", parent_operation: "xrefs" },
  });
  const parentId = (
    summary.normalized_result as { readonly parent_evidence_id: string }
  ).parent_evidence_id;
  const page = await harness.mcp.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parentId },
      view: { kind: "native-observation", offset: 3998, limit: 10 },
    },
  });
  if (page.isError) throw new Error(JSON.stringify(page));
  expect(parseEvidence(page.structuredContent).normalized_result).toMatchObject(
    {
      kind: "native-observation",
      parent_operation: "xrefs",
      coverage: { examined: 2, total: 4000, next_offset: null },
    },
  );
  const forced = await harness.mcp.callTool({
    name: "xrefs",
    arguments: { address: "0x400000", detail: "complete" },
  });
  if (forced.isError) throw new Error(JSON.stringify(forced));
  expect(parseEvidence(forced.structuredContent)).toMatchObject({
    operation: "xrefs",
    evidence_id: parentId,
    normalized_result: result,
  });
});

it("refuses summary before provider work when no retaining session is configured", async () => {
  let calls = 0;
  const server = createServer({
    kind: "fixed",
    analysis: {
      execute: async () => {
        calls++;
        return ok(
          createAnalysisExecution(procedureRows, {
            id: "fixture",
            name: "Fixture",
            version: "1",
          }),
        );
      },
    },
  });
  const client = await linkFixtureClient(server, {
    name: "unretained-native-summary",
    version: "1",
  });
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  for (const [name, parameters] of [
    ["list_procedures", {}],
    ["inspect_native_load_image", {}],
    ["procedure_address", { procedure: "fixture_main" }],
    ["procedure_callees", { procedure: "fixture_main" }],
    ["procedure_callers", { procedure: "fixture_main" }],
    ["resolve_containing_procedure", { address: "0x401001" }],
    ["get_call_graph", { address: "fixture_main" }],
    ["xrefs", { address: "0x401001" }],
  ] as const) {
    const reply = await client.callTool({
      name,
      arguments: { ...parameters, detail: "summary" },
    });
    expect(reply.isError).toBe(true);
    expect(parseMcpToolError(reply).error.code).toBe("capability_unavailable");
  }
  expect(calls).toBe(0);
});

it("projects imported inventories with an unknown artifact without inventing a path or opening a provider", async () => {
  const session = createTestBinarySession(() => {
    throw new Error("Retained views must not open a provider");
  });
  const source = createEvidence(
    unknownTarget("not-observed"),
    { id: "borrowed.native", name: "Borrowed engine", version: "1" },
    {
      operation: "list_procedures",
      parameters: {},
      result: procedureRows,
      limitations: [
        "The engine did not bind this observation to an artifact digest.",
      ],
    },
  );
  const recorded = session.recordEvidence(source);
  if (!recorded.ok) throw recorded.error;
  const server = createServer({ kind: "session", session });
  const client = await linkFixtureClient(server, {
    name: "unbound-native-views",
    version: "1",
  });
  onTestFinished(async () => {
    await client.close();
    await server.close();
    const closed = await session.close();
    if (!closed.ok) throw closed.error;
  });
  for (const view of [
    { kind: "summary" },
    { kind: "native-inventory", fields: [] },
  ]) {
    const reply = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: source.evidence_id },
        view,
      },
    });
    if (reply.isError) throw new Error(JSON.stringify(reply));
    const evidence = parseEvidence(reply.structuredContent);
    expect(evidence).toMatchObject({
      subject: {
        identity: { kind: "unknown", reason: "derived-from-linked-evidence" },
      },
      locations: [],
      evidence_links: [source.evidence_id],
      normalized_result: {
        artifact: null,
        source_provider: source.provider,
        source_parameters: {},
      },
    });
  }
});
