import { fixedAnalysisMcpConnector } from "../../fixtures/fixedAnalysisMcpConnector.js";
import { callOk } from "../../support/mcp/toolResult.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, describe, expect, it } from "vitest";

import { OFFICIAL_TOOL_CONTRACTS } from "../../../src/contracts/officialToolContracts.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { jsonObjectSchema } from "../../../src/domain/jsonValue.js";
import { HopperRemoteError } from "../../../src/hopper/HopperErrors.js";
import { err, ok as resultOk } from "../../../src/domain/result.js";
import { observed as ok } from "../../fixtures/analysisExecution.js";
import type { JsonValue } from "../../../src/domain/jsonValue.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { DEFAULT_AGENT_RESULT_BUDGET_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import { sha256Hex } from "../../../src/kernel/sha256Hex.js";
import { clientProjections } from "../../fixtures/mcpClientProjection.js";
import { HopperProvider } from "../../../src/hopper/HopperProvider.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { silentLogger } from "../../../src/logger.js";
import { composeBinarySession } from "../../../src/application/binary/BinarySessionComposition.js";
import { AnalysisProviderRegistry } from "../../../src/application/binary/AnalysisProviderRegistry.js";
import {
  createBinarySessionTargets,
  createTestBinarySession,
} from "../../fixtures/binarySession.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";

interface Invocation {
  readonly name: string;
  readonly arguments_: Readonly<Record<string, JsonValue>>;
}

const resources: Array<{ close(): Promise<void> }> = [];

it("returns typed Hopper byte-search unavailability without launching the provider", async () => {
  const [target] = await createBinarySessionTargets();
  const config = parseConfig({ HOPPER_LAUNCHER_PATH: process.execPath });
  if (!config.ok) throw config.error;
  const provider = new HopperProvider(config.value, silentLogger, {}, "linux");
  const session = composeBinarySession(
    new AnalysisProviderRegistry([provider]),
  );
  const { client } = await createApplicationMcpHarness({
    session,
    serverOptions: { logger: silentLogger },
    clientIdentity: { name: "hopper-byte-search-unavailable", version: "1" },
  });
  const opened = await client.callTool({
    name: "open_binary",
    arguments: { path: target },
  });
  expect(opened.isError).not.toBe(true);
  const result = await client.callTool({
    name: "search_bytes",
    arguments: { pattern: "48 8b" },
  });
  expect(result.isError).toBe(true);
  expect(parseMcpToolError(result)).toMatchObject({
    error: {
      code: "capability_unavailable",
      details: { provider_id: "hopper", operation: "search_bytes" },
    },
  });
});

it("reports type reference search as unavailable for Hopper without launching it", async () => {
  const [target] = await createBinarySessionTargets();
  const config = parseConfig({ HOPPER_LAUNCHER_PATH: process.execPath });
  if (!config.ok) throw config.error;
  const provider = new HopperProvider(config.value, silentLogger, {}, "linux");
  const session = composeBinarySession(
    new AnalysisProviderRegistry([provider]),
  );
  const { client } = await createApplicationMcpHarness({
    session,
    serverOptions: { logger: silentLogger },
    clientIdentity: { name: "hopper-type-references", version: "1" },
  });
  const opened = await client.callTool({
    name: "open_binary",
    arguments: { path: target },
  });
  expect(opened.isError).not.toBe(true);
  const result = await client.callTool({
    name: "find_native_type_references",
    arguments: { type: "/rea_caller_defined/session", field: "mask" },
  });
  expect(parseMcpToolError(result)).toMatchObject({
    error: {
      code: "capability_unavailable",
      details: {
        provider_id: "hopper",
        operation: "find_native_type_references",
      },
    },
  });
});

it("advertises strict masked-byte arguments and bounded pages", () => {
  const contract = OFFICIAL_TOOL_CONTRACTS.find(
    ({ name }) => name === "search_bytes",
  );
  expect(
    contract?.inputSchema.parse({ pattern: "48 8B ?? ?? 89" }),
  ).toMatchObject({ limit: 100 });
  expect(
    contract?.inputSchema.safeParse({ pattern: "48", ignored: true }).success,
  ).toBe(false);
  expect(
    contract?.inputSchema.safeParse({ pattern: "48", mask: "f0", limit: 1000 })
      .success,
  ).toBe(true);
});

describe("read_bytes contract", () => {
  it("accepts any positive read length and rejects zero", () => {
    const contract = OFFICIAL_TOOL_CONTRACTS.find(
      ({ name }) => name === "read_bytes",
    );
    expect(contract).toBeDefined();
    expect(
      contract?.inputSchema.safeParse({ address: "0x1000", length: 4097 })
        .success,
    ).toBe(true);
    expect(
      contract?.inputSchema.safeParse({ address: "0x1000", length: 0 }).success,
    ).toBe(false);
    expect(
      contract?.outputSchema.shape.normalized_result.safeParse({
        address: "0x1000",
        requested_bytes: 4097,
        returned_bytes: 4097,
        bytes_hex: "ff".repeat(4097),
        complete: true,
      }).success,
    ).toBe(true);
  });

  it("enforces the agent result budget on oversized reads and keeps complete bytes retrievable", async () => {
    const [target] = await createBinarySessionTargets();
    const invocations: Invocation[] = [];
    const payloadHex = `${"5a".repeat(20_000)}a5`;
    const smallHex = "deadbeef";
    const session = createTestBinarySession(() => ({
      execute: (name, arguments_) => {
        if (name === "health") return Promise.resolve(ok(null));
        invocations.push({ name, arguments_ });
        const length = Number(arguments_.length);
        const bytesHex = length > 1000 ? payloadHex : smallHex;
        return Promise.resolve(
          ok({
            address: "0x1000",
            requested_bytes: length,
            returned_bytes: bytesHex.length / 2,
            bytes_hex: bytesHex,
            complete: length === bytesHex.length / 2,
          }),
        );
      },
      close: () => Promise.resolve(resultOk(null)),
    }));
    const { REA_AGENT_RESULT_BUDGET_BYTES: _seed, ...environment } =
      process.env;
    const { client } = await createApplicationMcpHarness({
      session,
      serverOptions: { environment },
      testDelivery: "budgeted",
      clientIdentity: { name: "read-bytes-budget-test", version: "1.0.0" },
    });
    const opened = await client.callTool({
      name: "open_binary",
      arguments: { path: target },
    });
    expect(opened.isError).not.toBe(true);

    const small = await client.callTool({
      name: "read_bytes",
      arguments: { address: "0x1000", length: 4 },
    });
    expect(small.isError).not.toBe(true);
    expect(small.structuredContent).toMatchObject({
      normalized_result: {
        address: "0x1000",
        requested_bytes: 4,
        returned_bytes: 4,
        bytes_hex: smallHex,
        complete: true,
      },
    });
    expect(small._meta?.["rea/agent-budget-delivery"]).toBeUndefined();

    const largeLength = 100_000;
    const oversized = await client.callTool({
      name: "read_bytes",
      arguments: { address: "0x1000", length: largeLength },
    });
    expect(oversized.isError).not.toBe(true);
    const firstBlock = oversized.content[0];
    expect(firstBlock?.type).toBe("text");
    if (firstBlock?.type === "text")
      expect(Buffer.byteLength(firstBlock.text)).toBeLessThanOrEqual(
        DEFAULT_AGENT_RESULT_BUDGET_BYTES,
      );
    const { summary, delivery } = clientProjections(oversized) as {
      readonly summary: unknown;
      readonly delivery: {
        readonly kind: string;
        readonly evidence_id: string;
        readonly next: {
          readonly operation: string;
          readonly arguments: {
            readonly source: Record<string, string>;
            readonly view: Record<string, unknown>;
          };
        };
      };
    };
    const summaryEvidence = parseEvidence(summary);
    expect(summaryEvidence.operation).toBe("inspect_analysis_view");
    expect(summaryEvidence.normalized_result).toMatchObject({
      kind: "summary",
      parent_operation: "read_bytes",
      summary: {
        address: "0x1000",
        requested_bytes: largeLength,
        returned_bytes: 20_001,
        complete: false,
        bytes_sha256: sha256Hex(payloadHex, "hex"),
        preview_bytes: 128,
        preview_hex: payloadHex.slice(0, 256),
      },
    });
    expect(delivery.kind).toBe("agent-budget-summary");
    expect(delivery.next.operation).toBe("inspect_analysis_view");

    const explicitSummary = await client.callTool({
      name: "read_bytes",
      arguments: {
        address: "0x1000",
        length: largeLength,
        detail: "summary",
      },
    });
    expect(parseEvidence(explicitSummary.structuredContent).evidence_id).toBe(
      summaryEvidence.evidence_id,
    );

    const pages: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await client.callTool({
        name: delivery.next.operation,
        arguments: {
          ...delivery.next.arguments,
          view: { ...delivery.next.arguments.view, offset },
        },
      });
      expect(page.isError).not.toBe(true);
      const result = parseEvidence(page.structuredContent)
        .normalized_result as {
        readonly text: string;
        readonly coverage: { readonly next_offset: number | null };
      };
      pages.push(result.text);
      offset = result.coverage.next_offset;
    }
    const recovered = parseEvidence(JSON.parse(pages.join("")));
    expect(recovered.evidence_id).toBe(delivery.evidence_id);
    expect(recovered.normalized_result).toMatchObject({
      address: "0x1000",
      requested_bytes: largeLength,
      returned_bytes: 20_001,
      bytes_hex: payloadHex,
      complete: false,
    });

    const explicitComplete = await client.callTool({
      name: "read_bytes",
      arguments: {
        address: "0x1000",
        length: largeLength,
        detail: "complete",
      },
    });
    expect(explicitComplete.isError).not.toBe(true);
    expect(
      explicitComplete._meta?.["rea/agent-budget-delivery"],
    ).toBeUndefined();
    expect(explicitComplete.structuredContent).toMatchObject({
      normalized_result: {
        returned_bytes: 20_001,
        bytes_hex: payloadHex,
      },
    });
    for (const call of invocations)
      expect(call.arguments_).not.toHaveProperty("detail");
  });
});

describe("list_strings contract", () => {
  it("describes optional provider string metadata inline", () => {
    const contract = OFFICIAL_TOOL_CONTRACTS.find(
      ({ name }) => name === "list_strings",
    );
    expect(
      contract?.outputSchema.shape.normalized_result.safeParse([
        {
          address: "0x1000",
          value: "coffee",
          string: {
            encoding: "UTF-8",
            termination: "present_or_not_required",
            byte_length: 6,
          },
        },
        { address: "0x1008", value: "beans" },
      ]).success,
    ).toBe(true);
  });
});

afterEach(async () => {
  await Promise.all(
    resources.splice(0).map(async (resource) => resource.close()),
  );
});

const connect = fixedAnalysisMcpConnector(resources, "contract-test");

describe("official tool input contracts", () => {
  it("preserves every batch naming destination and rejects malformed own values before dispatch", async () => {
    const invocations: Invocation[] = [];
    const client = await connect({
      execute: (name, arguments_) => {
        invocations.push({ name, arguments_ });
        return Promise.resolve(ok({}));
      },
    });
    const names = JSON.parse('{"0x1000":"entry","__proto__":"other"}');
    await callOk(client, "set_addresses_names", { names });
    expect(invocations).toEqual([
      { name: "set_addresses_names", arguments_: { names } },
    ]);
    expect(JSON.stringify(invocations[0]!.arguments_)).toContain(
      '"__proto__":"other"',
    );
    for (const value of [42, null, {}]) {
      const result = await client.callTool({
        name: "set_addresses_names",
        arguments: {
          names: Object.fromEntries([
            ["0x1000", "entry"],
            ["__proto__", value],
          ]),
        },
      });
      expect(result.isError).toBe(true);
    }
    expect(invocations).toHaveLength(1);
  });

  it("rejects misspelled top-level inputs before dispatch and keeps record keys open", async () => {
    const invocations: Invocation[] = [];
    const client = await connect({
      execute: (name, arguments_) => {
        invocations.push({ name, arguments_ });
        return Promise.resolve(ok({}));
      },
    });
    const { tools } = await client.listTools();
    const advertisedByName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const contract of OFFICIAL_TOOL_CONTRACTS) {
      expect(advertisedByName.get(contract.name)?.inputSchema).toHaveProperty(
        "additionalProperties",
        false,
      );
    }
    const advertised = tools.find(({ name }) => name === "address_name");
    const recordTool = tools.find(({ name }) => name === "set_addresses_names");
    if (advertised === undefined || recordTool === undefined)
      throw new Error("Official tools were not advertised");

    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const validateAddressName = ajv.compile(advertised.inputSchema);
    const validateRecordInput = ajv.compile(recordTool.inputSchema);
    const typoInput = { adress: "0x1234" };
    expect(advertised.inputSchema).toHaveProperty(
      "additionalProperties",
      false,
    );
    expect(validateAddressName(typoInput)).toBe(false);
    expect(
      OFFICIAL_TOOL_CONTRACTS.find(
        ({ name }) => name === "address_name",
      )?.inputSchema.safeParse(typoInput).success,
    ).toBe(false);
    expect(validateRecordInput({ names: { "0x1000": "entry" } })).toBe(true);

    const result = await client.callTool({
      name: "address_name",
      arguments: typoInput,
    });
    expect(result.isError).toBe(true);
    expect(invocations).toEqual([]);
  });
});

describe("official Hopper proxy tools", () => {
  it("delivers every batch naming readback key in structured and text Evidence", async () => {
    const readback = JSON.parse(
      '{"0x1000":true,"__proto__":false,"constructor":true}',
    );
    const client = await connect({
      execute: () => Promise.resolve(ok(readback)),
    });
    const response = await client.callTool({
      name: "set_addresses_names",
      arguments: {
        names: JSON.parse(
          '{"0x1000":"entry","__proto__":"other","constructor":"named"}',
        ),
      },
    });
    expect(response.isError).toBeFalsy();
    const evidence = toolContract("set_addresses_names").outputSchema.parse(
      response.structuredContent,
    );
    const result = jsonObjectSchema.parse(evidence.normalized_result);
    expect(result).toEqual(readback);
    expect(Object.hasOwn(result, "__proto__")).toBe(true);
    const text = response.content.find((item) => item.type === "text");
    if (text?.type !== "text") throw new Error("Missing serialized Evidence");
    expect(
      jsonObjectSchema.parse(JSON.parse(text.text)).normalized_result,
    ).toEqual(readback);
  });

  it("returns stable safe MCP error content", async () => {
    const client = await connect({
      execute: () => Promise.resolve(err(new HopperRemoteError(-1, "denied"))),
    });
    const result = await client.callTool({
      name: "list_documents",
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toEqual({
      type: "text",
      text: JSON.stringify(parseMcpToolError(result)),
    });
  });

  it("binds list_procedures without adding omitted document arguments", async () => {
    const invocations: Invocation[] = [];
    const client = await connect({
      execute: (name, arguments_) => {
        invocations.push({ name, arguments_ });
        return Promise.resolve(
          ok([
            { address: "0x1", value: "procedure" },
            { address: "0x2", value: "procedure" },
          ]),
        );
      },
    });

    const result = await client.callTool({
      name: "list_procedures",
      arguments: {},
    });

    expect(result.structuredContent).toMatchObject({
      normalized_result: [
        { address: "0x1", value: "procedure" },
        { address: "0x2", value: "procedure" },
      ],
    });
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.name).toBe("list_procedures");
    expect(invocations[0]?.arguments_).toEqual({});
    expect(
      (await client.listTools()).tools.find(
        ({ name }) => name === "list_procedures",
      )?.inputSchema,
    ).not.toHaveProperty("properties.offset");
  });

  it("returns every search match inline in one provider call", async () => {
    const invocations: Invocation[] = [];
    const client = await connect({
      execute: (name, arguments_) => {
        invocations.push({ name, arguments_ });
        return Promise.resolve(
          ok([
            { address: "0x1", value: "coffee" },
            { address: "0x2", value: "coffee" },
          ]),
        );
      },
    });

    const result = await client.callTool({
      name: "search_strings",
      arguments: { pattern: "coffee" },
    });

    expect(result.structuredContent).toMatchObject({
      normalized_result: [
        { address: "0x1", value: "coffee" },
        { address: "0x2", value: "coffee" },
      ],
    });
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.arguments_).toMatchObject({ pattern: "coffee" });
    expect(
      (await client.listTools()).tools.find(
        ({ name }) => name === "search_strings",
      )?.inputSchema,
    ).not.toHaveProperty("properties.offset");
  });
});

it("returns typed Hopper instruction-search unavailability without launching the provider", async () => {
  const [target] = await createBinarySessionTargets();
  const config = parseConfig({ HOPPER_LAUNCHER_PATH: process.execPath });
  if (!config.ok) throw config.error;
  const provider = new HopperProvider(config.value, silentLogger, {}, "linux");
  const session = composeBinarySession(
    new AnalysisProviderRegistry([provider]),
  );
  const { client } = await createApplicationMcpHarness({
    session,
    serverOptions: { logger: silentLogger },
    clientIdentity: {
      name: "hopper-instruction-search-unavailable",
      version: "1",
    },
  });
  const opened = await client.callTool({
    name: "open_binary",
    arguments: { path: target },
  });
  expect(opened.isError).not.toBe(true);
  const result = await client.callTool({
    name: "search_instructions",
    arguments: { mnemonic: "cpuid" },
  });
  expect(result.isError).toBe(true);
  expect(parseMcpToolError(result)).toMatchObject({
    error: {
      code: "capability_unavailable",
      details: { provider_id: "hopper", operation: "search_instructions" },
    },
  });
});

it("advertises a strict instruction query that requires a criterion", () => {
  const contract = OFFICIAL_TOOL_CONTRACTS.find(
    ({ name }) => name === "search_instructions",
  );
  expect(contract?.inputSchema.parse({ scalar: "0x5a827999" })).toEqual({
    scalar: "0x5a827999",
    mode: "literal",
    case_sensitive: false,
    limit: 100,
  });
  expect(contract?.inputSchema.safeParse({ limit: 5 }).success).toBe(false);
  expect(
    contract?.inputSchema.safeParse({ mnemonic: "cpuid", ignored: true })
      .success,
  ).toBe(false);
  expect(
    contract?.inputSchema.safeParse({
      mnemonic: "^svc$",
      mode: "regex",
      procedure: "main",
      limit: 1000,
    }).success,
  ).toBe(true);
});
