import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { isJSONRPCResultResponse } from "@modelcontextprotocol/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { ErrorEvidenceTransport } from "./ErrorEvidenceTransport.js";
import { z } from "zod";
import { EvidenceMcpServerCore } from "./EvidenceMcpServerCore.js";
import { createToolResultDelivery } from "./toolResult.js";
import { DEFAULT_MCP_MAX_INPUT_ELEMENTS } from "../config/mcpInputBudget.js";
import { evidenceSchema } from "../domain/evidence.js";

const defaultElements = DEFAULT_MCP_MAX_INPUT_ELEMENTS;

const fixture = async (
  maximum?: number,
  element: z.ZodType = z.unknown(),
  responseBytes = 16_384,
) => {
  let validations = 0;
  let calls = 0;
  const canonical = z.strictObject({ values: z.array(element) });
  const server = new EvidenceMcpServerCore(
    { name: "input-capacity-fixture", version: "1" },
    maximum === undefined ? {} : { maxToolInputElements: maximum },
    undefined,
    createToolResultDelivery(responseBytes),
  );
  server.registerTool(
    "capacity_probe",
    {
      inputSchema: {
        "~standard": {
          ...canonical["~standard"],
          validate: (value: unknown) => {
            validations++;
            return canonical["~standard"].validate(value);
          },
        },
      },
    },
    async (input) => {
      calls++;
      return {
        content: [{ type: "text", text: JSON.stringify(input.values) }],
      };
    },
  );
  const client = new Client({ name: "input-capacity-client", version: "1" });
  onTestFinished(async () => {
    try {
      await client.close();
    } finally {
      await server.close();
    }
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, validations: () => validations, calls: () => calls };
};

const refusal = (result: Awaited<ReturnType<Client["callTool"]>>): unknown => {
  expect(result.isError).toBe(true);
  const text = result.content.find((part) => part.type === "text")?.text;
  return JSON.parse(text ?? "null");
};

it.each([244, 245])(
  "keeps whole characters at the diagnostic preview boundary after %i letters",
  async (letters) => {
    const prefix = "a".repeat(letters);
    const message = prefix + "🌐" + "b".repeat(20_000);
    const f = await fixture(
      undefined,
      z.string().refine(() => false, { message }),
    );
    const result = await f.client.callTool({
      name: "capacity_probe",
      arguments: { values: ["example"] },
    });
    expect(refusal(result)).toMatchObject({
      error: {
        code: "resource_constraint",
        details: {
          reported_limits: {
            diagnostic_preview:
              "values.0: " + prefix + (letters === 244 ? "🌐" : ""),
            diagnostic_truncated: true,
          },
        },
      },
    });
    expect(f.calls()).toBe(0);
  },
);

it("fits the longest whole-character diagnostic prefix in a smaller reply", async () => {
  const message = "🌐".repeat(4_096);
  const f = await fixture(
    undefined,
    z.string().refine(() => false, { message }),
    4096,
  );
  const result = await f.client.callTool({
    name: "capacity_probe",
    arguments: { values: ["example"] },
  });
  const {
    error: {
      details: { reported_limits: limits },
    },
  } = z
    .object({
      error: z.object({
        details: z.object({
          reported_limits: z.object({
            diagnostic_preview: z.string(),
            diagnostic_truncated: z.literal(true),
            result_budget_bytes: z.number(),
          }),
        }),
      }),
    })
    .parse(refusal(result));
  expect(limits.diagnostic_preview).toMatch(/^values\.0: 🌐+$/u);
  expect(limits.diagnostic_preview.length).toBeLessThan(256);
  const used = Buffer.byteLength(JSON.stringify(result));
  expect(used).toBeLessThanOrEqual(limits.result_budget_bytes);
  expect(used + Buffer.byteLength("🌐")).toBeGreaterThan(
    limits.result_budget_bytes,
  );
});

it("refuses oversized Evidence arrays before canonical validation can expand diagnostics", async () => {
  const f = await fixture(undefined, evidenceSchema);
  const result = await f.client.callTool({
    name: "capacity_probe",
    arguments: { values: Array.from({ length: 1_024 }, () => ({})) },
  });
  expect(f.validations()).toBe(0);
  expect(f.calls()).toBe(0);
  expect(refusal(result)).toMatchObject({
    error: {
      code: "resource_constraint",
      retryable: false,
      details: {
        operation: "capacity_probe",
        resource: "transport",
        reported_limits: { max_input_elements: defaultElements },
        limit: {
          control_kind: "environment",
          environment: "REA_MCP_MAX_INPUT_ELEMENTS",
          effective_value: defaultElements,
          unit: "count",
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          default_value: defaultElements,
          applies_at: "next_startup",
        },
      },
    },
  });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(4096);
  await f.client.ping();
});

it("recognizes a nested input limit before validation regardless of SDK wording", async () => {
  const f = await fixture(8);
  const send = ErrorEvidenceTransport.prototype.send;
  const reply = vi.spyOn(ErrorEvidenceTransport.prototype, "send");
  onTestFinished(() => {
    reply.mockRestore();
  });
  reply.mockImplementationOnce(function (
    this: ErrorEvidenceTransport,
    message,
    options,
  ) {
    if (!isJSONRPCResultResponse(message) || message.result["isError"] !== true)
      throw new Error("Expected an SDK refusal");
    return send.call(
      this,
      {
        ...message,
        result: {
          ...message.result,
          content: [{ type: "text", text: "Too many input values." }],
        },
      },
      options,
    );
  });
  const result = await f.client.callTool({
    name: "capacity_probe",
    arguments: {
      values: [
        { a: 0, b: 1, c: 2 },
        { a: 0, b: 1, c: 2 },
      ],
    },
  });
  expect(f.validations()).toBe(0);
  expect(f.calls()).toBe(0);
  expect(refusal(result)).toMatchObject({
    error: { details: { reported_limits: { max_input_elements: 8 } } },
  });
});

it("admits the exact selected allowance without altering the values or schema", async () => {
  const f = await fixture(4);
  const result = await f.client.callTool({
    name: "capacity_probe",
    arguments: { values: ["one", "two", "three"] },
  });
  expect(result.isError).not.toBe(true);
  expect(result.content).toEqual([
    { type: "text", text: '["one","two","three"]' },
  ]);
  expect(f.validations()).toBe(1);
  expect(f.calls()).toBe(1);
  const { tools } = await f.client.listTools();
  expect(
    tools.find((tool) => tool.name === "capacity_probe")?.inputSchema,
  ).toMatchObject({
    type: "object",
    properties: { values: { type: "array" } },
  });
});

it("preserves ordinary canonical refusals and advertised schemas across allowances", async () => {
  const bounded = await fixture(4);
  const selected = await fixture(Infinity);
  const request = {
    name: "capacity_probe",
    arguments: { values: "not-an-array" },
  };
  const boundedError = refusal(await bounded.client.callTool(request));
  const selectedError = refusal(await selected.client.callTool(request));
  expect(boundedError).toEqual(selectedError);
  expect(boundedError).toMatchObject({ error: { code: "invalid_request" } });
  expect(bounded.validations()).toBe(1);
  expect(bounded.calls()).toBe(0);
  expect((await bounded.client.listTools()).tools).toEqual(
    (await selected.client.listTools()).tools,
  );
});
