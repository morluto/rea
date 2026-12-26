import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
  SdkErrorCode,
} from "@modelcontextprotocol/client";
import {
  completable,
  createMcpHandler,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type JSONRPCResultResponse,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

import { CallerAbort, OwnerCancellation } from "../domain/analysisErrorCore.js";
import { InvestigationRecords } from "../application/investigation/InvestigationRecords.js";
import { OFFICIAL_TOOL_CONTRACTS } from "../contracts/officialToolContracts.js";
import { TOOL_CONTRACTS } from "../contracts/toolContracts.js";
import { EvidenceMcpServer } from "./EvidenceMcpServer.js";
import {
  currentMcpRequestSignal,
  ErrorEvidenceTransport,
} from "./ErrorEvidenceTransport.js";
import { currentMcpToolRequest } from "./McpToolRequest.js";
import { TargetContentTransport } from "./environment/targetContentTransport.js";
import { TARGET_CONTENT_RESULT_META } from "./toolResultEncoding.js";
import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import { ok } from "../domain/result.js";
import { createDeferred } from "../../tests/fixtures/binarySession.js";
import {
  phaseArrival,
  phaseGate,
  type PhaseGate,
} from "../../tests/support/lifecycleHarness.js";
import { createToolResultDelivery } from "./toolResult.js";

const SERVER_INFO = { name: "evidence-server", version: "1" };

const firstText = (result: {
  readonly content: readonly {
    readonly type: string;
    readonly text?: string;
  }[];
}): string | undefined => {
  for (const item of result.content) {
    if (item.type === "text") return item.text;
  }
  return undefined;
};

const expectFittingSdkValidationRecovery = (result: {
  readonly isError?: boolean | undefined;
  readonly content: readonly {
    readonly type: string;
    readonly text?: string;
  }[];
}): void => {
  expect(result.isError).toBe(true);
  expect(JSON.parse(firstText(result) ?? "null")).toMatchObject({
    error: {
      code: "invalid_request",
      recovery: {
        kind: "inspect_input_contract",
        operation: "procedure_pseudo_code",
      },
      details: {
        operation: "procedure_pseudo_code",
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: ["required"],
            reason: "missing_argument",
            expected: "string",
          }),
          expect.objectContaining({
            path: ["unexpected"],
            reason: "unknown_argument",
          }),
        ]),
      },
    },
  });
};

const expectEscapedSdkDiagnosticRetention = async (
  client: Client,
  records: InvestigationRecords,
  previousEvidenceId: string,
): Promise<void> => {
  const quotedKey = '"\\'.repeat(350);
  const quoted = await client.callTool({
    name: "procedure_pseudo_code",
    arguments: { required: "present", [quotedKey]: true },
  });
  expect(quoted.isError).toBe(true);
  expect(JSON.parse(firstText(quoted) ?? "null")).toMatchObject({
    error: {
      code: "resource_constraint",
      details: {
        reported_limits: {
          evidence_reference: { kind: "retained-evidence" },
        },
      },
    },
  });
  expect(Buffer.byteLength(JSON.stringify(quoted))).toBeLessThan(4096);
  const bundle = records.exportEvidenceBundle();
  expect(bundle.records).toHaveLength(2);
  const quotedOriginal = bundle.records.find(
    (record) => record.evidence_id !== previousEvidenceId,
  );
  expect(quotedOriginal?.raw_result).toMatchObject({
    content: [{ text: expect.stringContaining(quotedKey) }],
  });
};

const evidenceServer = (
  options: { records?: InvestigationRecords; budget?: number } = {},
) => {
  const { records, budget = 4096 } = options;
  return new EvidenceMcpServer(
    SERVER_INFO,
    { capabilities: {} },
    records === undefined
      ? undefined
      : (evidence) => records.recordEvidence(evidence),
    createToolResultDelivery(budget),
  );
};

const MODERN = { versionNegotiation: { mode: { pin: "2026-07-28" } } } as const;

const connectStdio = async (
  server: EvidenceMcpServer,
  options?: ConstructorParameters<typeof Client>[1],
) => {
  const client = new Client({ name: "evidence-client", version: "1" }, options);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const serving = serveStdio(() => server, { transport: serverTransport });
  onTestFinished(async () => {
    await Promise.all([client.close(), serving.close()]);
  });
  await client.connect(clientTransport);
  return { client, clientTransport };
};

const holdTool = (server: EvidenceMcpServer, inputSchema?: z.ZodObject) => {
  const handler = phaseGate();
  const observed = createDeferred<unknown>();
  const finished = createDeferred<void>();
  let started = false;
  const run = async (signal: AbortSignal) => {
    signal.addEventListener("abort", () => observed.resolve(signal.reason), {
      once: true,
    });
    started = true;
    try {
      await handler.hold();
      return { content: [{ type: "text" as const, text: "finished" }] };
    } finally {
      finished.resolve();
    }
  };
  if (inputSchema === undefined)
    server.registerTool("held", {}, (context) => run(context.mcpReq.signal));
  else
    server.registerTool("held", { inputSchema }, (_input, context) =>
      run(context.mcpReq.signal),
    );
  onTestFinished(async () => {
    handler.release();
    if (started) await finished.promise;
  });
  return { handler, observed: observed.promise };
};

it.each([
  ["with", z.strictObject({})],
  ["without", undefined],
])(
  "aborts a running tool %s an input schema with a caller abort that keeps the client's reason",
  async (_name, inputSchema) => {
    const server = evidenceServer();
    const { handler, observed } = holdTool(server, inputSchema);
    const { client } = await connectStdio(server, MODERN);
    const controller = new AbortController();
    const pending = client.callTool(
      { name: "held" },
      { signal: controller.signal },
    );
    const rejected = expect(pending).rejects.toMatchObject({
      code: SdkErrorCode.RequestTimeout,
      message: "user stopped",
    });
    await handler.reached(pending, "held tool handler entry");
    controller.abort("user stopped");
    await rejected;
    const reason = await observed;
    expect(reason).toBeInstanceOf(CallerAbort);
    expect(reason).toMatchObject({
      kind: "request-cancelled",
      clientReason: "user stopped",
      name: "AbortError",
    });
  },
);

it("reports owner shutdown to the handler when transport close invokes onclose", async () => {
  const server = evidenceServer();
  const { handler, observed } = holdTool(server, z.strictObject({}));
  const { client } = await connectStdio(server, MODERN);
  const pending = client.callTool({ name: "held" }).catch(() => undefined);
  await handler.reached(pending, "held tool handler entry");
  await server.close();
  expect(await observed).toBe(OwnerCancellation.ownerClosed);
  await pending;
});

describe("Modern protocol error delivery", () => {
  it("preserves the modern wire envelope when replacing an oversized error", async () => {
    const records = new InvestigationRecords();
    const delivery = createToolResultDelivery(16384);
    const info = { name: "wire-error-recovery", version: "1" };
    const handler = createMcpHandler(() => {
      const server = new EvidenceMcpServer(
        info,
        { capabilities: {} },
        (evidence) => records.recordEvidence(evidence),
        delivery,
      );
      server.registerTool(
        "procedure_pseudo_code",
        { inputSchema: z.strictObject({ selected: z.string() }) },
        async () => ({ content: [{ type: "text", text: "valid call" }] }),
      );
      return server;
    });
    const responses: unknown[] = [];
    const transport = new StreamableHTTPClientTransport(
      new URL("http://rea-test.invalid/mcp"),
      {
        fetch: async (url, init) => {
          const response = await handler.fetch(new Request(url, init));
          if (
            response.headers.get("content-type")?.includes("application/json")
          )
            responses.push(await response.clone().json());
          return response;
        },
      },
    );
    const client = new Client(info, {
      versionNegotiation: {
        mode: { pin: "2026-07-28" },
      },
    });
    try {
      await client.connect(transport);
      const invalidField = `unexpected_${"x".repeat(5000)}_tail`;
      const fitting = await client.callTool({
        name: "procedure_pseudo_code",
        arguments: { [invalidField]: true },
      });
      expect(fitting.isError).toBe(true);
      expect(JSON.parse(firstText(fitting) ?? "null")).toMatchObject({
        error: {
          code: "invalid_request",
          recovery: {
            kind: "inspect_input_contract",
            operation: "procedure_pseudo_code",
          },
          details: {
            issues: [{ message: expect.stringContaining(invalidField) }],
          },
        },
      });

      const recovered = await client.callTool({
        name: "procedure_pseudo_code",
        arguments: { selected: "value", ["x".repeat(20000)]: true },
      });
      expect(recovered.isError).toBe(true);
      expect(recovered.structuredContent).toBeUndefined();
      expect(JSON.parse(firstText(recovered) ?? "null")).toMatchObject({
        error: {
          code: "resource_constraint",
          details: {
            reported_limits: {
              evidence_reference: { kind: "retained-evidence" },
            },
          },
        },
      });
      expect(records.exportEvidenceBundle().records).toHaveLength(1);

      const valid = await client.callTool({
        name: "procedure_pseudo_code",
        arguments: { selected: "value" },
      });
      expect(firstText(valid)).toBe("valid call");
      const toolResponse = z.object({
        result: z.object({ content: z.array(z.unknown()) }).passthrough(),
      });
      const toolResults = responses.flatMap((response) => {
        const parsed = toolResponse.safeParse(response);
        return parsed.success ? [parsed.data.result] : [];
      });
      expect(toolResults).toHaveLength(3);
      for (const result of toolResults) {
        expect(result.resultType).toBe("complete");
        expect(result._meta).toMatchObject({
          "io.modelcontextprotocol/serverInfo": info,
        });
      }
      expect(Buffer.byteLength(JSON.stringify(toolResults[1]))).toBeLessThan(
        16384,
      );
      expect(toolResults[1]?._meta).toMatchObject({
        provenance: { untrusted_content: true, source: "analysis_target" },
      });
    } finally {
      await client.close();
      await handler.close();
    }
  });
});

describe("SDK validation error delivery", () => {
  it.each(["2025-11-25", "2026-07-28"])(
    "bounds and retains errors through the public stdio entry on %s",
    async (revision) => {
      const records = new InvestigationRecords();
      const server = evidenceServer({ records });
      server.registerTool(
        "procedure_pseudo_code",
        { inputSchema: z.strictObject({ required: z.string() }) },
        async () => ({ content: [{ type: "text", text: "valid call" }] }),
      );
      const oversizedKey = `unexpected_${"x".repeat(6000)}`;
      const replies: JSONRPCResultResponse[] = [];
      const { client, clientTransport } = await connectStdio(
        server,
        revision === "2026-07-28"
          ? { versionNegotiation: { mode: { pin: revision } } }
          : { supportedProtocolVersions: [revision] },
      );

      expect(client.getNegotiatedProtocolVersion()).toBe(revision);
      const receive = clientTransport.onmessage;
      clientTransport.onmessage = (message) => {
        if (isJSONRPCResultResponse(message)) replies.push(message);
        receive?.(message);
      };

      const valid = await client.callTool({
        name: "procedure_pseudo_code",
        arguments: { required: "present" },
      });
      expect(valid.content).toContainEqual({
        type: "text",
        text: "valid call",
      });
      const fitting = await client.callTool({
        name: "procedure_pseudo_code",
        arguments: { unexpected: true },
      });
      expectFittingSdkValidationRecovery(fitting);

      await expect(
        client.callTool({ name: "missing_tool", arguments: {} }),
      ).rejects.toThrow(
        "Call tools/list, select an advertised tool, and retry",
      );

      const oversized = await client.callTool({
        name: "procedure_pseudo_code",
        arguments: { required: "present", [oversizedKey]: true },
      });
      expect(oversized.isError).toBe(true);
      expect(oversized.structuredContent).toBeUndefined();
      expect(oversized._meta).toEqual({
        provenance: { untrusted_content: true, source: "analysis_target" },
        ...(revision === "2026-07-28"
          ? {
              "io.modelcontextprotocol/serverInfo": {
                ...SERVER_INFO,
              },
            }
          : {}),
      });
      expect(Buffer.byteLength(JSON.stringify(oversized))).toBeLessThan(4096);
      const oversizedError = z
        .object({
          error: z.object({
            code: z.string(),
            details: z.object({
              reported_limits: z.record(z.string(), z.unknown()),
            }),
          }),
        })
        .parse(JSON.parse(firstText(oversized) ?? "null"));
      expect(oversizedError.error.code).toBe("resource_constraint");
      const reportedLimits = oversizedError.error.details.reported_limits;
      expect(reportedLimits).toMatchObject({
        evidence_reference: {
          kind: "retained-evidence",
          evidence_id: expect.any(String),
        },
        diagnostic_truncated: true,
      });
      expect(reportedLimits).not.toHaveProperty("retention");
      const bundle = records.exportEvidenceBundle();
      expect(bundle.records).toHaveLength(1);
      expect(bundle.records[0]?.operation).toBe("mcp_tool_error");
      expect(bundle.records[0]?.raw_result).toMatchObject({
        isError: true,
        content: [
          { type: "text", text: expect.stringContaining(oversizedKey) },
        ],
      });
      const evidenceReference = z
        .object({ evidence_id: z.string() })
        .parse(reportedLimits.evidence_reference);
      expect(bundle.records[0]?.evidence_id).toBe(
        evidenceReference.evidence_id,
      );

      await expectEscapedSdkDiagnosticRetention(
        client,
        records,
        evidenceReference.evidence_id,
      );

      const recovered = await client.callTool({
        name: "procedure_pseudo_code",
        arguments: { required: "present" },
      });
      expect(recovered.content).toContainEqual({
        type: "text",
        text: "valid call",
      });
      for (const reply of replies) {
        expect(reply.result.resultType).toBe(
          revision === "2026-07-28" ? "complete" : undefined,
        );
        expect(
          Buffer.byteLength(JSON.stringify(reply)) + 1,
        ).toBeLessThanOrEqual(4096);
      }
    },
  );
});

const refusedArguments = async (
  name: (typeof OFFICIAL_TOOL_CONTRACTS)[number]["name"],
  args: Record<string, unknown>,
) => {
  const contract = OFFICIAL_TOOL_CONTRACTS.find((item) => item.name === name);
  if (contract === undefined)
    throw new Error(`Missing official contract: ${name}`);
  const server = evidenceServer();
  server.registerTool(
    name,
    { inputSchema: contract.inputSchema as z.ZodTypeAny },
    async () => ({ content: [{ type: "text", text: "valid call" }] }),
  );
  const { client } = await connectStdio(server, MODERN);
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  const { error } = JSON.parse(firstText(result) ?? "null");
  expect(error.code).toBe("invalid_request");
  return error;
};

it.each([
  ["procedure_pseudo_code", "address", "procedure"],
  ["read_function_instructions", "address", "procedure"],
  ["search_strings", "query", "pattern"],
] as const)(
  "guides a %s caller from %s to %s without repeating the diagnostic",
  async (tool, supplied, expected) => {
    const error = await refusedArguments(tool, { [supplied]: "0x401000" });
    expect(error.details.issues).toContainEqual(
      expect.objectContaining({
        path: [supplied],
        reason: "unknown_argument",
        expected,
        message: expect.stringMatching(new RegExp(`${supplied}.*${expected}`)),
      }),
    );
    expect(error.remediation.action).toMatch(
      new RegExp(`${expected}.*${supplied}`),
    );
    expect(error.message).not.toContain(supplied);
  },
);

it("keeps an unexplained argument in the diagnostics beside a guided one", async () => {
  const error = await refusedArguments("read_function_instructions", {
    address: "0x401000",
    count: 10,
  });
  expect(error.remediation.action).toMatch(/procedure.*address/u);
  const count = error.details.issues.find(
    (issue: { path: string[] }) => issue.path[0] === "count",
  );
  expect(count).toMatchObject({ reason: "unknown_argument" });
  expect(count.expected).toBeUndefined();
  expect(count.message).toBeUndefined();
  expect(error.message).toContain("count");
});

it("reuses the tool registration input projection across SDK listings", async () => {
  const server = evidenceServer();
  const schema = z.strictObject({ value: z.string() });
  const standard = schema["~standard"];
  const input = vi.fn(standard.jsonSchema.input);
  Object.defineProperty(schema, "~standard", {
    value: { ...standard, jsonSchema: { ...standard.jsonSchema, input } },
  });
  server.registerTool(
    "counted_input",
    { description: "Count input projections", inputSchema: schema },
    async () => ({ content: [] }),
  );
  expect(input).toHaveBeenCalledExactlyOnceWith({ target: "draft-2020-12" });

  const { client } = await connectStdio(server);

  const first = await client.listTools();
  expect(first.tools).toMatchObject([
    {
      name: "counted_input",
      description: "Count input projections",
      inputSchema: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
      },
    },
  ]);
  expect(input).toHaveBeenCalledTimes(1);
  expect(await client.listTools()).toEqual(first);
  expect(input).toHaveBeenCalledTimes(1);
});

it("skips object-root output schema projection on output=off while keeping runtime validation and legacy wrapping", async () => {
  const server = new EvidenceMcpServer(
    { name: "output-off-skip-test", version: "1" },
    { capabilities: {} },
    undefined,
    createToolResultDelivery(4096),
    undefined,
    "off",
  );
  let objectOutputCalls = 0;
  const spyObjectOutput = z.strictObject({ count: z.int() });
  const baseStandard = spyObjectOutput["~standard"];
  Object.defineProperty(spyObjectOutput, "~standard", {
    value: {
      ...baseStandard,
      jsonSchema: {
        ...baseStandard.jsonSchema,
        output: (options: unknown) => {
          objectOutputCalls += 1;
          return baseStandard.jsonSchema.output(options as never);
        },
      },
    },
  });
  server.registerTool(
    "object_tool",
    {
      inputSchema: z.strictObject({ n: z.int() }),
      outputSchema: spyObjectOutput,
    },
    async ({ n }) => ({
      content: [],
      structuredContent: n >= 0 ? { count: n } : ({ count: "bad" } as never),
    }),
  );
  const nonObjectUnionOutput = z.union([
    z.strictObject({ status: z.literal("ok") }),
    z.string(),
  ]);
  server.registerTool(
    "union_tool",
    {
      inputSchema: z.strictObject({}),
      outputSchema: nonObjectUnionOutput,
    },
    async () => ({
      content: [],
      structuredContent: { status: "ok" as const },
    }),
  );
  const { client } = await connectStdio(server, {
    supportedProtocolVersions: ["2025-11-25"],
  });

  expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
  const listed = await client.listTools();
  expect(objectOutputCalls).toBe(0);
  for (const tool of listed.tools) expect(tool.outputSchema).toBeUndefined();

  const valid = await client.callTool({
    name: "object_tool",
    arguments: { n: 42 },
  });
  expect(valid.isError).toBeFalsy();
  expect(valid.structuredContent).toEqual({ count: 42 });

  const invalidOutput = await client.callTool({
    name: "object_tool",
    arguments: { n: -1 },
  });
  expect(invalidOutput.isError).toBe(true);

  const wrapped = await client.callTool({
    name: "union_tool",
    arguments: {},
  });
  expect(wrapped.isError).toBeFalsy();
  expect(wrapped.structuredContent).toEqual({ result: { status: "ok" } });
});

describe("unknown MCP tool remediation", () => {
  const registerRealCatalogServer = (
    advertisedToolFamilies?: ReadonlySet<string>,
  ) => {
    const server = new EvidenceMcpServer(
      { name: "unknown-tool-real-catalog-test", version: "1" },
      {},
      undefined,
      createToolResultDelivery(64 * 1024),
      undefined,
      undefined,
      undefined,
      advertisedToolFamilies,
    );
    const noopInput = z.strictObject({});
    for (const contract of TOOL_CONTRACTS) {
      server.registerTool(
        contract.name,
        { description: contract.description, inputSchema: noopInput },
        async () => ({ content: [{ type: "text", text: "ok" }] }),
      );
    }
    return server;
  };

  const callUnknownMessage = async (
    client: Client,
    name: string,
  ): Promise<string> => {
    try {
      await client.callTool({ name, arguments: {} });
    } catch (error) {
      expect(error).toMatchObject({ code: -32602 });
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error(`expected unknown tool call ${name} to fail`);
  };

  it("suggests advertised decompilers and narrows native procedure requests on the real catalog", async () => {
    const server = registerRealCatalogServer();
    const { client } = await connectStdio(server);

    const decompileMessage = await callUnknownMessage(client, "decompile");
    expect(decompileMessage).toContain(
      "Closest advertised tools: batch_decompile, decompile_all, decompile_jeb_item, decompile_jvm_artifact, inspect_jvm_decompiler.",
    );
    expect(decompileMessage).not.toContain("discover_tools");

    const hyphenMessage = await callUnknownMessage(client, "inspect-signature");
    expect(hyphenMessage).toContain(
      "Closest advertised tool: inspect_signature.",
    );

    const fallbackMessage = await callUnknownMessage(
      client,
      "decompile_nonexistent_variant",
    );
    expect(fallbackMessage).toContain("batch_decompile");
    expect(fallbackMessage).toContain("decompile_all");
    expect(fallbackMessage).toContain("decompile_jvm_artifact");
    const procedureMessage = await callUnknownMessage(
      client,
      "decompile-procedure",
    );
    expect(procedureMessage).toContain("procedure_pseudo_code");

    const secretProbe = `untrusted_probe_${"z".repeat(200)}`;
    const oversizedMessage = await callUnknownMessage(client, secretProbe);
    expect(oversizedMessage).toContain(
      "Call tools/list, select an advertised tool, and retry; do not repeat the unknown tool name.",
    );
    expect(oversizedMessage).not.toContain("Closest advertised");
    expect(oversizedMessage).not.toContain("untrusted_probe_");

    const followUp = await client.callTool({
      name: "open_binary",
      arguments: {},
    });
    expect(followUp.isError).toBeFalsy();
    expect(firstText(followUp)).toBe("ok");
  });

  it("points unknown decompile calls to discover_tools under hot/cold on the real catalog without leaking cold tools", async () => {
    const server = registerRealCatalogServer();
    server.enableProgressiveCatalog();
    const { client } = await connectStdio(server);

    const hiddenAlias = await callUnknownMessage(client, "inspect-signature");
    expect(hiddenAlias).not.toContain("inspect_signature");
    expect(hiddenAlias).toContain("discover_tools");

    const coldMessage = await callUnknownMessage(client, "decompile");
    expect(coldMessage).toContain(
      "Call discover_tools to find and load an in-scope tool, then retry; do not repeat the unknown tool name.",
    );
    expect(coldMessage).not.toContain("batch_decompile");
    expect(coldMessage).not.toContain("decompile_all");
    expect(coldMessage).not.toContain("procedure_pseudo_code");
    expect(coldMessage).not.toContain("tools/list");

    const hotMessage = await callUnknownMessage(client, "open-binary");
    expect(hotMessage).toContain("open_binary");
    expect(hotMessage).toContain("call discover_tools");

    const loaded = await client.callTool({
      name: "discover_tools",
      arguments: { names: ["procedure_pseudo_code"] },
    });
    expect(loaded.isError).not.toBe(true);

    const afterLoadMessage = await callUnknownMessage(client, "decompile");
    expect(afterLoadMessage).toContain(
      "Closest advertised tool: procedure_pseudo_code.",
    );
    expect(afterLoadMessage).not.toContain("batch_decompile");
    expect(afterLoadMessage).not.toContain("decompile_all");
  });

  it("excludes out-of-scope tools hidden by advertisedToolFamilies on the real catalog", async () => {
    const server = registerRealCatalogServer(new Set(["session"]));
    const { client } = await connectStdio(server);

    const message = await callUnknownMessage(client, "decompile");
    expect(message).not.toContain("batch_decompile");
    expect(message).not.toContain("decompile_all");
    expect(message).not.toContain("procedure_pseudo_code");
    expect(message).toContain(
      "Call tools/list, select an advertised tool, and retry",
    );
    const inScopeMessage = await callUnknownMessage(client, "open-binary");
    expect(inScopeMessage).toContain("Closest advertised tool: open_binary.");
    expect(inScopeMessage).not.toContain("decompile_all");
    await expect(
      client.callTool({ name: "decompile_all", arguments: {} }),
    ).rejects.toThrow(/disabled.*Ask.*--tool-families session,enhanced\./u);
  });
});

const responseFor = (
  received: readonly unknown[],
  id: number,
  kind: "result" | "error",
): unknown =>
  received.find(
    (message) =>
      typeof message === "object" &&
      message !== null &&
      kind in message &&
      "id" in message &&
      message.id === id,
  );

const connectRaw = async (
  server: EvidenceMcpServer,
  holdReply?: (transport: InMemoryTransport) => void,
) => {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const received: unknown[] = [];
  clientTransport.onmessage = (message) => received.push(message);
  holdReply?.(serverTransport);
  const serving = serveStdio(() => server, { transport: serverTransport });
  const lifetime = createDeferred<void>();
  onTestFinished(async () => {
    lifetime.resolve();
    await Promise.all([clientTransport.close(), serving.close()]);
  });
  await clientTransport.start();
  await clientTransport.send({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "dup-client", version: "1" },
    },
  });
  await expect
    .poll(() => responseFor(received, 0, "result"))
    .toMatchObject({ id: 0 });
  await clientTransport.send({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  const request = async (
    id: number,
    method: string,
    params: Record<string, unknown>,
  ) => {
    await clientTransport.send({ jsonrpc: "2.0", id, method, params });
  };
  return {
    received,
    request,
    callTool: (id: number) =>
      request(id, "tools/call", { name: "admitted_tool", arguments: {} }),
    complete: (id: number, value: string) =>
      request(id, "completion/complete", {
        ref: { type: "ref/prompt", name: "held" },
        argument: { name: "topic", value },
      }),
    cancel: async (requestId: number, reason: string) => {
      await clientTransport.send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId, reason },
      });
    },
    lifetime: lifetime.promise,
  };
};

const expectDuplicateRefusal = async (
  received: readonly unknown[],
  id: number,
): Promise<void> => {
  await expect
    .poll(() => responseFor(received, id, "error"))
    .toMatchObject({ jsonrpc: "2.0", id, error: { code: -32600 } });
};

const holdResultSend = (
  transport: {
    send: (message: JSONRPCMessage, ...rest: never[]) => Promise<void>;
  },
  id: number,
): PhaseGate => {
  const gate = phaseGate();
  const original = transport.send.bind(transport);
  let held = false;
  transport.send = async (message: JSONRPCMessage, ...rest: never[]) => {
    if (!held && isJSONRPCResultResponse(message) && message.id === id) {
      held = true;
      await gate.hold();
    }
    return original(message, ...rest);
  };
  return gate;
};

describe("duplicate in-flight request IDs", () => {
  it("rejects duplicate in-flight tools/call request IDs without orphaning BinarySession admission", async () => {
    const records = new InvestigationRecords();
    const server = evidenceServer({ records });
    const handler = phaseGate();
    const calls = new Set<Promise<unknown>>();
    const session = {
      withAdmittedAnalysis: (
        _op: string,
        _signal: AbortSignal | undefined,
        run: (analysis: never) => Promise<unknown>,
      ) => {
        const p = run({} as never).then((value) => ok(value));
        calls.add(p);
        void p.finally(() => calls.delete(p));
        return p;
      },
    } as unknown as BinarySessionPort;
    let invocations = 0;
    server.registerTool(
      "admitted_tool",
      { inputSchema: z.strictObject({}) },
      async () => {
        invocations += 1;
        const req = currentMcpToolRequest();
        if (req === undefined) throw new Error("Missing McpToolRequest");
        await req.admit(session, "admitted_tool", undefined, async () => {
          await handler.hold();
          return "done";
        });
        return { content: [{ type: "text", text: "ok" }] };
      },
    );
    const { received, callTool, lifetime } = await connectRaw(server);
    onTestFinished(() => {
      handler.release();
    });

    await callTool(42);
    await handler.reached(lifetime, "first admitted_tool call");

    await callTool(42);
    await expectDuplicateRefusal(received, 42);
    expect(invocations).toBe(1);

    handler.release();
    await expect.poll(() => responseFor(received, 42, "result")).toBeDefined();
    await Promise.all(calls);
    expect(calls.size).toBe(0);
  });

  it("TargetContentTransport preserves target-content metadata across overlapping request IDs", async () => {
    const [clientTransport, rawServerTransport] =
      InMemoryTransport.createLinkedPair();
    const wrapped = new TargetContentTransport(rawServerTransport);
    const receivedByServer: unknown[] = [];
    const receivedByClient: unknown[] = [];
    wrapped.onmessage = (m) => receivedByServer.push(m);
    clientTransport.onmessage = (m) => receivedByClient.push(m);
    await Promise.all([clientTransport.start(), wrapped.start()]);
    try {
      await clientTransport.send({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "a", arguments: {} },
      });
      await clientTransport.send({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "b", arguments: {} },
      });
      await expect.poll(() => receivedByServer.length).toBe(2);

      await wrapped.send({
        jsonrpc: "2.0",
        id: 7,
        result: { content: [{ type: "text", text: "first" }] },
      });
      await wrapped.send({
        jsonrpc: "2.0",
        id: 7,
        result: { content: [{ type: "text", text: "second" }] },
      });
      await expect.poll(() => receivedByClient.length).toBe(2);
      for (const message of receivedByClient) {
        expect(isJSONRPCResultResponse(message as never)).toBe(true);
        const result = (message as JSONRPCResultResponse).result as {
          _meta?: Record<string, unknown>;
        };
        expect(result._meta).toMatchObject(TARGET_CONTENT_RESULT_META);
      }
    } finally {
      await Promise.all([clientTransport.close(), wrapped.close()]);
    }
  });

  it("rejects a tools/call that reuses an in-flight prompts/get id", async () => {
    const records = new InvestigationRecords();
    const server = evidenceServer({ records });
    const promptGate = phaseGate();
    let invocations = 0;
    server.registerCanonicalPrompt(
      "held",
      { argsSchema: z.object({}) },
      async () => {
        await promptGate.hold();
        return {
          messages: [
            {
              role: "user" as const,
              content: { type: "text" as const, text: "prompt-ok" },
            },
          ],
        };
      },
    );
    server.registerTool(
      "admitted_tool",
      { inputSchema: z.strictObject({}) },
      async () => {
        invocations += 1;
        return { content: [{ type: "text", text: "tool-ok" }] };
      },
    );
    const { received, request, callTool, lifetime } = await connectRaw(server);
    onTestFinished(() => {
      promptGate.release();
    });

    await request(11, "prompts/get", { name: "held", arguments: {} });
    await promptGate.reached(lifetime, "held prompts/get");
    await callTool(11);
    await expectDuplicateRefusal(received, 11);
    expect(invocations).toBe(0);

    promptGate.release();
    await expect
      .poll(() => responseFor(received, 11, "result"))
      .toMatchObject({
        jsonrpc: "2.0",
        id: 11,
        result: {
          messages: [
            { role: "user", content: { type: "text", text: "prompt-ok" } },
          ],
        },
      });
    expect(invocations).toBe(0);

    await callTool(11);
    await expect
      .poll(() =>
        received.filter(
          (message) =>
            typeof message === "object" &&
            message !== null &&
            "result" in message &&
            "id" in message &&
            message.id === 11,
        ),
      )
      .toEqual([
        expect.objectContaining({
          result: {
            messages: [
              { role: "user", content: { type: "text", text: "prompt-ok" } },
            ],
          },
        }),
        expect.objectContaining({
          result: { content: [{ type: "text", text: "tool-ok" }] },
        }),
      ]);
    expect(invocations).toBe(1);
  });

  it("drops a completion reply cancelled during recovery before the raw write", async () => {
    const server = evidenceServer({ records: new InvestigationRecords() });
    const completions: { signal: AbortSignal; abortedAtEntry: boolean }[] = [];
    server.registerCanonicalPrompt(
      "held",
      {
        argsSchema: z.object({
          topic: completable(z.string(), async (value) => {
            const signal = currentMcpRequestSignal();
            if (signal === undefined)
              throw new Error("missing completion signal");
            completions.push({ signal, abortedAtEntry: signal.aborted });
            return [value];
          }),
        }),
      },
      async () => ({
        messages: [
          {
            role: "user",
            content: { type: "text", text: "unused" },
          },
        ],
      }),
    );
    const { received, complete, cancel, lifetime } = await connectRaw(server);
    const offered = phaseArrival<{
      publication: Promise<void>;
      cancellation: Promise<void>;
    }>();
    const send = ErrorEvidenceTransport.prototype.send;
    const wrapper = vi
      .spyOn(ErrorEvidenceTransport.prototype, "send")
      .mockImplementationOnce(function (
        this: ErrorEvidenceTransport,
        message,
        options,
      ) {
        const publication = send.call(this, message, options);
        if (isJSONRPCResultResponse(message) && message.id === 7)
          offered.arrive({ publication, cancellation: cancel(7, "stop") });
        return publication;
      });
    onTestFinished(() => {
      wrapper.mockRestore();
    });

    await complete(7, "first");
    const { publication, cancellation } = await offered.reached(
      lifetime,
      "completion reply recovery",
    );
    await Promise.all([publication, cancellation]);
    expect(completions).toHaveLength(1);
    expect(completions[0]?.signal.aborted).toBe(true);
    expect(completions[0]?.signal.reason).toMatchObject({
      kind: "request-cancelled",
      clientReason: "stop",
    });
    expect(responseFor(received, 7, "result")).toBeUndefined();

    await complete(7, "retry");
    await expect
      .poll(() => responseFor(received, 7, "result"))
      .toMatchObject({
        id: 7,
        result: { completion: { values: ["retry"] } },
      });
    expect(completions).toHaveLength(2);
    expect(completions[1]?.abortedAtEntry).toBe(false);
    expect(completions[1]?.signal).not.toBe(completions[0]?.signal);
  });

  it("keeps a completion id reserved until the in-flight reply settles", async () => {
    const records = new InvestigationRecords();
    const server = evidenceServer({ records });
    const signals: AbortSignal[] = [];
    const handler = phaseGate();
    server.registerCanonicalPrompt(
      "held",
      {
        argsSchema: z.object({
          topic: completable(z.string(), async () => {
            const signal = currentMcpRequestSignal();
            if (signal === undefined)
              throw new Error("missing completion signal");
            signals.push(signal);
            if (signals.length > 1) await handler.hold();
            return ["value"];
          }),
        }),
      },
      async () => ({
        messages: [
          {
            role: "user",
            content: { type: "text", text: "unused" },
          },
        ],
      }),
    );
    let replyGate: PhaseGate | undefined;
    const { received, complete, cancel, lifetime } = await connectRaw(
      server,
      (transport) => {
        replyGate = holdResultSend(transport, 7);
      },
    );
    if (replyGate === undefined) throw new Error("Missing reply gate");
    onTestFinished(() => {
      replyGate?.release();
      handler.release();
    });

    await complete(7, "v");
    await replyGate.reached(lifetime, "first completion reply send");
    await cancel(7, "stop");
    await complete(7, "v");
    await expectDuplicateRefusal(received, 7);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[0]?.reason).toBeInstanceOf(CallerAbort);
    expect(signals[0]?.reason).toMatchObject({
      kind: "request-cancelled",
      clientReason: "stop",
    });

    replyGate.release();
    await expect
      .poll(() => responseFor(received, 7, "result"))
      .toMatchObject({
        jsonrpc: "2.0",
        id: 7,
        result: { completion: { values: ["value"] } },
      });
    await complete(7, "again");
    await handler.reached(lifetime, "reused completion id");
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);
    await cancel(7, "next");
    expect(signals[1]?.aborted).toBe(true);
    expect(signals[1]?.reason).toBeInstanceOf(CallerAbort);
    expect(signals[1]?.reason).toMatchObject({
      kind: "request-cancelled",
      clientReason: "next",
    });
  });

  it("releases a completion id when cancellation arrives before the reply", async () => {
    const records = new InvestigationRecords();
    const server = evidenceServer({ records });
    const signals: AbortSignal[] = [];
    const first = phaseGate();
    const second = phaseGate();
    server.registerCanonicalPrompt(
      "held",
      {
        argsSchema: z.object({
          topic: completable(z.string(), async () => {
            const signal = currentMcpRequestSignal();
            if (signal === undefined)
              throw new Error("missing completion signal");
            signals.push(signal);
            await (signals.length === 1 ? first : second).hold();
            return ["value"];
          }),
        }),
      },
      async () => ({
        messages: [
          {
            role: "user",
            content: { type: "text", text: "unused" },
          },
        ],
      }),
    );
    const { received, complete, cancel, lifetime } = await connectRaw(server);
    onTestFinished(() => {
      first.release();
      second.release();
    });

    await complete(7, "v");
    await first.reached(lifetime, "first completion handler");
    await cancel(7, "stop");
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[0]?.reason).toMatchObject({
      kind: "request-cancelled",
      clientReason: "stop",
    });
    await complete(7, "next");
    await second.reached(lifetime, "reused completion after cancel");
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);
    expect(responseFor(received, 7, "error")).toBeUndefined();
  });
});

it("settles every MCP close hook when one throws synchronously", async () => {
  const server = evidenceServer();
  const first = new Error("first close");
  const second = new Error("second close");
  let finished = false;
  server.registerCloseHook(() => {
    throw first;
  });
  server.registerCloseHook(async () => {
    await Promise.resolve();
    finished = true;
    throw second;
  });
  const result: unknown = await server.close().catch((cause: unknown) => cause);
  expect(finished).toBe(true);
  expect(result).toBeInstanceOf(AggregateError);
  expect((result as AggregateError).errors).toEqual([first, second]);
});
