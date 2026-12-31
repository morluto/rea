import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/server";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";

import {
  TOOL_CONTRACTS,
  toolContract,
} from "../../../src/contracts/toolContracts.js";
import { advertisedInputJsonSchema } from "../../../src/contracts/toolSchemaMetadata.js";
import { advertiseTool } from "../../../src/contracts/advertisedTool.js";
import { createCatalogDigests } from "../../../src/contracts/catalog/catalogIdentity.js";
import { analysisSettingIds } from "../../../src/domain/analysisSettingDefinitions.js";
import { fetchedSourceMapLimitsSchema } from "../../../src/domain/sourceMapLimits.js";
import { processScenarioSchema } from "../../../src/domain/process/processScenario.js";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { toolRegistrationOptions } from "../../../src/server/toolRegistrationOptions.js";
import { schemaBytes } from "../../../src/contracts/advertisedSchemaValidator.fixture.js";
import { createTestMcp } from "../../support/mcp/mcpFixture.js";
import { arrayItemSchemaError } from "../../fixtures/mcpClientSchemaConstraints.js";
import { servedToolCatalog } from "../../fixtures/servedToolCatalog.js";
import {
  advertisedToolPresentation,
  COMPACT_INPUT_SCHEMA_BUDGET_BYTES,
} from "../../../src/contracts/mcpSchemaPresentation.js";

interface AdvertisedTool {
  readonly name: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown> | undefined;
  readonly description?: string | undefined;
}

const listToolsThroughTransport = async (
  server: EvidenceMcpServer,
): Promise<readonly AdvertisedTool[]> => {
  const mcp = createTestMcp();
  onTestFinished(() => mcp.close());
  const client = await mcp.connect(server, {
    name: "compact-profile",
    version: "0",
  });
  return (await client.listTools()).tools;
};

const registerCatalog = (server: EvidenceMcpServer): void => {
  for (const contract of TOOL_CONTRACTS)
    server.registerTool(
      contract.name,
      toolRegistrationOptions(contract),
      async () => ({ content: [] }),
    );
};

const compactServer = (): EvidenceMcpServer =>
  new EvidenceMcpServer(
    { name: "compact-profile", version: "0" },
    { capabilities: {} },
    undefined,
    createToolResultDelivery(STDIO_DEFAULT_MAX_BUFFER_SIZE),
  );

const canonicalTools = (): readonly AdvertisedTool[] =>
  TOOL_CONTRACTS.map((contract) => ({
    name: contract.name,
    inputSchema: advertisedInputJsonSchema(contract),
  }));

it("advertises compact inputs and guidance with matching default catalog identity", async () => {
  const compact = compactServer();
  registerCatalog(compact);
  const compactTools = await listToolsThroughTransport(compact);
  expect(compactTools).toHaveLength(TOOL_CONTRACTS.length);
  const byName = new Map(compactTools.map((tool) => [tool.name, tool]));
  const comparison = byName.get("compare_artifacts");
  for (const source of ['kind:"path"', "evidence-file", "retained-evidence"])
    expect(comparison?.description).toContain(source);
  expect(comparison?.description).toContain(
    "Pass summaries whose complete parent is in this session or bundle.",
  );
  expect(byName.get("cluster_artifacts")?.description).toContain(
    "Pass summaries whose parent is complete.",
  );
  expect(comparison?.description).toContain("inspect_analysis_view");
  expect(comparison?.description).toContain("artifact-comparison");
  expect(comparison?.inputSchema).toMatchObject({
    properties: {
      detail: { description: expect.stringContaining("parent_evidence_id") },
    },
  });
  for (const contract of TOOL_CONTRACTS) {
    const tool = byName.get(contract.name);
    const expected = advertiseTool(
      {
        description: toolRegistrationOptions(contract).description,
        inputSchema: advertisedInputJsonSchema(contract),
      },
      advertisedToolPresentation("off"),
    );
    expect(tool?.inputSchema, contract.name).toEqual(expected.inputSchema);
    expect(tool?.description, contract.name).toBe(expected.description);
    expect(tool?.inputSchema.description, contract.name).toBeUndefined();
  }

  const identity = createCatalogDigests();
  expect(compact.catalogIdentity.digests).toEqual(identity);
  for (const tool of compactTools)
    expect(tool.inputSchema, tool.name).not.toHaveProperty("examples");
  expect(
    compactTools.filter(({ description }) =>
      description?.includes("Example arguments: "),
    ).length,
  ).toBeGreaterThan(0);
});

it("detects missing client-required items in nested array alternatives", () => {
  const malformed = {
    type: "object",
    properties: {
      payload: {
        type: ["null", "array"],
        items: { type: ["string", "array"] },
      },
    },
  };
  expect(arrayItemSchemaError(malformed, "injected")).toBe(
    "injected.properties.payload.items: tool parameters array type must have items",
  );
  expect(arrayItemSchemaError({ type: "array", items: false }, "closed")).toBe(
    "closed: tool parameters array type must have items",
  );
});

it("preserves arbitrary nested JSON values at the converted SDK boundary", async () => {
  const contract = {
    ...toolContract("binary_session"),
    inputSchema: z.strictObject({ value: z.unknown() }),
  };
  const value = {
    deeply_nested: [[[[null, true, 7, "text"]]], { mixed: [[], [false]] }],
  };
  {
    const server = compactServer();
    server.registerTool(
      contract.name,
      toolRegistrationOptions(contract),
      async () => ({ content: [] }),
    );
    const tool = (await listToolsThroughTransport(server)).find(
      ({ name }) => name === contract.name,
    );
    if (tool === undefined) throw new Error("Probe tool was not advertised");
    const validate = new Ajv2020({
      strict: false,
      validateFormats: false,
    }).compile(tool.inputSchema);
    expect(contract.inputSchema.safeParse({ value }).success).toBe(true);
    expect(validate({ value })).toBe(true);
  }
});

it("keeps SDK-converted and canonical schemas valid and accepting canonical examples", async () => {
  let checkedCanonicalRestrictions = false;
  for (const profile of ["canonical", "compact"] as const) {
    let tools: readonly AdvertisedTool[];
    if (profile === "canonical") tools = canonicalTools();
    else {
      const server = compactServer();
      registerCatalog(server);
      tools = await listToolsThroughTransport(server);
    }
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const contractsByName = new Map<string, (typeof TOOL_CONTRACTS)[number]>(
      TOOL_CONTRACTS.map((contract) => [contract.name, contract]),
    );
    for (const tool of tools) {
      expect(
        arrayItemSchemaError(tool.inputSchema, tool.name),
        `${profile} profile: ${tool.name}`,
      ).toBeUndefined();
      expect(
        ajv.validateSchema(tool.inputSchema),
        `${profile} profile, ${tool.name}: ${ajv.errorsText(ajv.errors)}`,
      ).toBe(true);
      const contract = contractsByName.get(tool.name);
      const validate = ajv.compile(tool.inputSchema);
      for (const example of contract?.examples ?? [])
        expect(
          validate(example.input),
          `${profile} profile, ${tool.name}: ${example.title}`,
        ).toBe(true);
    }
    if (profile === "canonical") {
      const adb = tools.find(({ name }) => name === "start_adb_activity");
      const managed = tools.find(
        ({ name }) => name === "inspect_managed_members",
      );
      const wasm = tools.find(({ name }) => name === "inspect_wasm_artifact");
      if (adb === undefined || managed === undefined || wasm === undefined)
        throw new Error("Missing ADB, managed member, or WASM inspection tool");
      const validateAdb = ajv.compile(adb.inputSchema);
      const activity = {
        serial: "emulator-5554",
        action: "android.intent.action.MAIN",
      };
      expect(
        validateAdb({
          ...activity,
          extras: [
            { key: "bool", type: "boolean", value: "false" },
            { key: "int", type: "int", value: "-3" },
            { key: "long", type: "long", value: "9007199254740993" },
            { key: "float", type: "float", value: "-1.25" },
          ],
        }),
      ).toBe(true);
      for (const [type, value] of [
        ["boolean", ""],
        ["boolean", "yes"],
        ["int", "1.5"],
        ["long", ""],
        ["float", "garbage"],
      ])
        expect(
          validateAdb({
            ...activity,
            extras: [{ key: "invalid", type, value }],
          }),
          `${type}: ${value}`,
        ).toBe(false);
      const validateManaged = ajv.compile(managed.inputSchema);
      expect(
        validateManaged({
          path: "/artifacts/program.dll",
          type_names: ["Fixture.Program", "Missing.Type"],
        }),
      ).toBe(true);
      expect(
        validateManaged({
          path: "/artifacts/program.dll",
          type_names: ["Fixture.Program", "Fixture.Program"],
        }),
      ).toBe(false);
      const validateWasm = ajv.compile(wasm.inputSchema);
      expect(
        validateWasm({ path: "/artifacts/program", detail: "summary" }),
      ).toBe(true);
      expect(
        validateWasm({ path: "/artifacts/program", detail: "brief" }),
      ).toBe(false);
      for (const command_timeout_ms of [1, 42_000, 2_147_483_647])
        expect(
          validateWasm({ path: "/artifacts/program", command_timeout_ms }),
        ).toBe(true);
      for (const command_timeout_ms of [
        0,
        -1,
        1.5,
        2_147_483_648,
        "1000",
        null,
      ])
        expect(
          validateWasm({ path: "/artifacts/program", command_timeout_ms }),
          String(command_timeout_ms),
        ).toBe(false);
      checkedCanonicalRestrictions = true;
    }
  }
  expect(checkedCanonicalRestrictions).toBe(true);
});

it("states dependency keywords as prose in the listed tool description", async () => {
  const compact = compactServer();
  registerCatalog(compact);
  const compactTools = await listToolsThroughTransport(compact);
  const sqlite = canonicalTools().find(
    ({ name }) => name === "inspect_sqlite_database",
  );
  expect(sqlite?.inputSchema).toHaveProperty(
    ["dependentRequired", "row_limit"],
    ["table"],
  );
  const compactSqlite = compactTools.find(
    ({ name }) => name === "inspect_sqlite_database",
  );
  expect(compactSqlite?.description).toContain(
    "When schema_scope is selected_table, also provide table.",
  );
  expect(compactSqlite?.description).toContain(
    "When row_limit is provided, also provide table.",
  );
  expect(JSON.stringify(compactSqlite?.inputSchema)).not.toContain(
    "also provide",
  );
});

it("retains parameter types and avoids client-side reference expansion", async () => {
  const server = compactServer();
  registerCatalog(server);
  const tools = await listToolsThroughTransport(server);
  for (const tool of tools) {
    expect(JSON.stringify(tool.inputSchema), tool.name).not.toContain(
      '"$ref":',
    );
  }
  const comparison = tools.find(
    ({ name }) => name === "compare_managed_members",
  );
  expect(comparison?.inputSchema.properties).toMatchObject({
    left: { type: "object" },
  });
  const ledger = tools.find(
    ({ name }) => name === "build_reconstruction_obligation_ledger",
  );
  expect(ledger?.inputSchema.properties).toMatchObject({
    evidence_bundle: { type: "object" },
    reviewed_obligations: { type: "array" },
    manifest: { type: "object" },
  });
  const coverage = tools.find(
    ({ name }) => name === "evaluate_reconstruction_coverage",
  );
  expect(coverage?.inputSchema.properties).toMatchObject({
    coverage: { type: "object" },
    boundary_id: { type: "string" },
  });
});

describe("MCP compact input schema canonical enforcement", () => {
  it("still rejects canonical-invalid arguments the compact advertisement accepts", async () => {
    const server = compactServer();
    const contract = TOOL_CONTRACTS.find(
      ({ name }) => name === "capture_process_scenario",
    );
    if (contract === undefined)
      throw new Error("Process capture contract was not registered");
    let handlerCalled = false;
    server.registerTool(
      contract.name,
      toolRegistrationOptions(contract),
      async () => {
        handlerCalled = true;
        return {
          content: [{ type: "text" as const, text: "handler ran" }],
          isError: true,
        };
      },
    );
    const mcp = createTestMcp();
    onTestFinished(() => mcp.close());
    const client = await mcp.connect(server, {
      name: "compact-validation",
      version: "0",
    });
    const advertised = (await client.listTools()).tools.find(
      ({ name }) => name === contract.name,
    );
    if (advertised === undefined)
      throw new Error("Process capture tool was not advertised");
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const validate = ajv.compile(advertised.inputSchema);
    const valid = { executable: "node", environment: { APP_MODE: "test" } };
    const reserved = {
      executable: "node",
      environment: { REA_PROCESS_RUN_ID: "caller-value" },
    };
    const reservedWithTrailingNewline = {
      executable: "node",
      environment: { "REA_PROCESS_RUN_ID\n": "caller-value" },
    };
    expect(validate(valid)).toBe(true);
    expect(processScenarioSchema.safeParse(valid).success).toBe(true);
    expect(advertised.description).toContain("REA_PROCESS_RUN_ID is reserved");
    expect(processScenarioSchema.safeParse(reserved).success).toBe(false);
    expect(validate(reservedWithTrailingNewline)).toBe(true);
    expect(
      processScenarioSchema.safeParse(reservedWithTrailingNewline).success,
    ).toBe(true);
    const result = await client.callTool({
      name: contract.name,
      arguments: reserved,
    });
    expect(result.isError).toBe(true);
    expect(handlerCalled).toBe(false);
  });

  it("compacts plain standard schemas that are not Zod instances", async () => {
    const server = compactServer();
    const contract = TOOL_CONTRACTS.find(
      ({ name }) => name === "inspect_web_network_capture",
    );
    if (contract === undefined)
      throw new Error("Network capture contract was not registered");
    const registration = toolRegistrationOptions(contract);
    const inputSchema = {
      "~standard": {
        ...registration.inputSchema["~standard"],
        vendor: "rea-application",
        validate: (value: unknown) => ({ value }),
      },
    };
    server.registerTool(
      contract.name,
      { ...registration, inputSchema },
      async () => ({ content: [] }),
    );
    const tools = await listToolsThroughTransport(server);
    const advertised = tools.find(({ name }) => name === contract.name);
    if (advertised === undefined)
      throw new Error("Network capture tool was not advertised");
    expect(schemaBytes(advertised.inputSchema)).toBeLessThanOrEqual(
      COMPACT_INPUT_SCHEMA_BUDGET_BYTES,
    );
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    expect(ajv.validateSchema(advertised.inputSchema)).toBe(true);
  });
});

it("preserves nested resource validation through the SDK catalog and canonical handler", async () => {
  {
    const source = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "https://example.test/root.json",
      type: "object",
      definitions: {
        value: { type: "string" },
        child: {
          $id: "child.json",
          type: "object",
          definitions: { value: { type: "number" } },
          properties: { value: { $ref: "#/definitions/value" } },
          required: ["value"],
          additionalProperties: false,
        },
      },
      properties: { child: { $ref: "#/definitions/child" } },
      required: ["child"],
      additionalProperties: false,
    };
    const canonical = new Ajv2020({ strict: false }).compile(source);
    const registration = toolRegistrationOptions(
      toolContract("binary_session"),
    );
    const inputSchema = {
      "~standard": {
        ...registration.inputSchema["~standard"],
        vendor: "rea-resource-fixture",
        jsonSchema: {
          ...registration.inputSchema["~standard"].jsonSchema,
          input: () => source,
        },
        validate: (value: unknown) =>
          canonical(value)
            ? { value }
            : { issues: [{ message: "Invalid resource value" }] },
      },
    };
    const server = compactServer();
    let calls = 0;
    server.registerTool("resource_fixture", { inputSchema }, async () => {
      calls++;
      return { content: [{ type: "text", text: "accepted" }] };
    });
    const mcp = createTestMcp();
    onTestFinished(() => mcp.close());
    const client = await mcp.connect(server, {
      name: "resource-scope",
      version: "1",
    });
    const definition = (await client.listTools()).tools.find(
      ({ name }) => name === "resource_fixture",
    );
    if (definition === undefined) throw new Error("Missing resource fixture");
    const advertised = new Ajv2020({ strict: false }).compile(
      definition.inputSchema,
    );
    for (const value of [7, "seven"]) {
      const args = { child: { value } };
      expect(advertised(args)).toBe(canonical(args));
      const result = await client.callTool({
        name: "resource_fixture",
        arguments: args,
      });
      expect(result.isError === true).toBe(!canonical(args));
    }
    expect(calls).toBe(1);
  }
});

it("keeps root detail guidance so callers can choose bounded summaries", async () => {
  const compact = compactServer();
  registerCatalog(compact);
  const compactTools = await listToolsThroughTransport(compact);
  const detailGuidance = (tools: readonly AdvertisedTool[]) =>
    Object.fromEntries(
      tools.flatMap(({ name, inputSchema }) => {
        const detail = (
          inputSchema.properties as Record<string, Record<string, unknown>>
        )?.detail;
        return typeof detail?.description === "string"
          ? [[name, detail.description]]
          : [];
      }),
    );
  const expected = detailGuidance(canonicalTools());
  expect(Object.keys(expected)).toEqual(
    expect.arrayContaining(["inspect_artifact", "inspect_macho"]),
  );
  const served = detailGuidance(compactTools);
  expect(served).toEqual(expected);
  const recovery = "details.reported_limits.agent_budget.next";
  const page = "Page with kind evidence-json.";
  const view = "inspect_analysis_view kind evidence-json.";
  for (const [name, instruction] of [
    ["inspect_python_wheel", page],
    ["inspect_nuget_nupkg", page],
    ["inspect_baml", page],
    ["inventory_managed_features", view],
    ["recover_protobuf_descriptors", view],
    ["inspect_managed_artifact", "inspect_analysis_view kind managed."],
  ] as const) {
    const description = compactTools.find(
      (tool) => tool.name === name,
    )?.description;
    expect(description, name).toContain(instruction);
    if (name === "inspect_managed_artifact") {
      expect(description).toContain("delivery.next");
      expect(description).toContain("delivery.rerun");
    }
    expect(description, name).not.toContain(recovery);
    expect(served[name], name).toContain(recovery);
    expect(served[name], name).toContain("inspect_analysis_view");
    expect(served[name], name).toContain(
      "normalized_result.parent_evidence_id",
    );
  }
});

it.each([
  [
    "export_environment_bundle",
    "name",
    {
      source: { kind: "evidence-file", path: "/capture.json" },
      output_directory: "/bundle",
    },
  ],
  [
    "measure_build_task",
    "task",
    { bundle: "/bundle", model: "test-model", budget_usd: 1 },
  ],
] as const)(
  "declares portable names for %s in the canonical input schema",
  (name, field, base) => {
    const contract = toolContract(name);
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const validate = ajv.compile(advertisedInputJsonSchema(contract));
    for (const [name, accepted] of [
      [undefined, field === "name"],
      ["replay-2", true],
      ["123-replay", true],
      ["a".repeat(63), true],
      ["a".repeat(64), false],
      ["../escape", false],
      ["Uppercase", false],
      ["two--hyphens", false],
      ["trailing\n", false],
      ["con", false],
      ["com1", false],
      ["lpt9", false],
      ["123", false],
      ["0128", false],
      ["0x", false],
      ["0xffffffff", false],
      ["0xg", true],
      ["com10", true],
    ] as const) {
      const input = {
        ...base,
        ...(name === undefined ? {} : { [field]: name }),
      };
      expect(validate(input), JSON.stringify(input)).toBe(accepted);
      expect(contract.inputSchema.safeParse(input).success).toBe(accepted);
    }
  },
);

it("advertises the opt-in required by fetched source map limits", async () => {
  const name = "analyze_web_bundle";
  const tool = (await servedToolCatalog()).find((entry) => entry.name === name);
  const schema = toolContract(name).inputSchema;
  const target = {
    cdp_endpoint: "http://127.0.0.1:9222",
    target_id: "fixture",
  };
  const input = { ...target, source_map_limits: { fetch_bytes: 100 } };
  expect(schema.safeParse(input).success).toBe(false);
  expect(schema.safeParse({ ...input, fetch_source_maps: false }).success).toBe(
    false,
  );
  expect(schema.safeParse({ ...input, fetch_source_maps: true }).success).toBe(
    true,
  );
  expect(
    schema.safeParse({ ...target, source_map_fetch_timeout_ms: 1000 }),
  ).toMatchObject({ success: true, data: { fetch_source_maps: false } });
  const limits = tool?.inputSchema.properties?.source_map_limits;
  for (const key of Object.keys(fetchedSourceMapLimitsSchema.shape))
    expect(limits).toMatchObject({ description: expect.stringContaining(key) });
  expect(limits).toMatchObject({
    description: expect.stringMatching(
      /requires fetch_source_maps.*true.*fetch_bytes/iu,
    ),
  });
});

it("serves every input schema within Codex's compaction threshold with setting IDs enumerated", async () => {
  const served = await servedToolCatalog();
  for (const tool of served)
    expect(schemaBytes(tool.inputSchema), tool.name).toBeLessThanOrEqual(5_000);
  const bundle = served.find(({ name }) => name === "analyze_web_bundle");
  expect(bundle?.inputSchema).toMatchObject({
    properties: {
      detail: { enum: ["complete", "summary"] },
      cdp_endpoint: { pattern: expect.any(String) },
      discovery_timeout_ms: { minimum: 1 },
      target_id: { description: expect.stringContaining("CDP target") },
    },
  });
  expect(bundle?.description).toContain(
    "`include_script_sources` must be true",
  );
  for (const key of ["include_console_text", "include_script_sources"])
    expect(bundle?.inputSchema.properties?.[key]).not.toHaveProperty(
      "description",
    );
  const settings = served.find(
    ({ name }) => name === "update_analysis_settings",
  );
  expect(settings?.inputSchema).toMatchObject({
    properties: {
      changes: {
        items: {
          properties: {
            setting: { enum: analysisSettingIds },
            action: { enum: ["set", "reset"] },
          },
          required: ["setting", "action"],
        },
      },
    },
  });
  const validate = new Ajv2020({ strict: false }).compile(
    settings!.inputSchema,
  );
  const reset = {
    changes: [{ setting: "asar.max_header_bytes", action: "reset" }],
  };
  expect(validate(reset)).toBe(true);
  expect(
    validate({ changes: [{ setting: "unknown.setting", action: "reset" }] }),
  ).toBe(false);
  const contract = toolContract("update_analysis_settings");
  expect(contract.inputSchema.safeParse(reset).success).toBe(true);
  expect(
    contract.inputSchema.safeParse({
      changes: [{ setting: "asar.max_header_bytes", action: "set", value: 0 }],
    }).success,
  ).toBe(false);
});
