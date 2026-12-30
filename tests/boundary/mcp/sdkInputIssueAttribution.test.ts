import {
  McpServer,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import { expect, it } from "vitest";
import { z } from "zod";
import { createServer } from "../../../src/server/createServer.js";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { observed } from "../../fixtures/analysisExecution.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";

const malformedRead = { address: 123, length: 0, document: false };
const readIssues = [
  { path: ["address"], reason: "invalid_type", expected: "string" },
  { path: ["length"], reason: "out_of_range", minimum: 1 },
  { path: ["document"], reason: "invalid_type", expected: "string" },
];

mcpTest(
  "keeps concurrent validation issues attached to their own tool call",
  async ({ mcp }) => {
    let calls = 0;
    const server = createServer({
      kind: "fixed",
      analysis: {
        execute: () => {
          calls += 1;
          return Promise.resolve(observed(null));
        },
      },
    });
    const client = await mcp.connect(server);
    const [read, search, missing] = await Promise.all([
      client.callTool({
        name: "read_bytes",
        arguments: malformedRead,
      }),
      client.callTool({
        name: "search_bytes",
        arguments: { pattern: 123, limit: 0, cursor: 23 },
      }),
      client.callTool({ name: "read_bytes", arguments: {} }),
    ]);
    expect(parseMcpToolError(read)).toMatchObject({
      error: {
        code: "invalid_request",
        details: {
          issues: readIssues,
        },
      },
    });
    expect(parseMcpToolError(search)).toMatchObject({
      error: {
        code: "invalid_request",
        details: {
          issues: [
            { path: ["pattern"], reason: "invalid_type", expected: "string" },
            { path: ["limit"], reason: "out_of_range", minimum: 1 },
            { path: ["cursor"], reason: "invalid_type", expected: "string" },
          ],
        },
      },
    });
    expect(parseMcpToolError(missing)).toMatchObject({
      error: {
        code: "invalid_request",
        details: {
          issues: [
            {
              path: ["address"],
              reason: "missing_argument",
              expected: "string",
            },
          ],
        },
      },
    });
    expect(calls).toBe(0);
    await expect(client.ping()).resolves.toBeDefined();
  },
);

it("preserves field diagnostics over production stdio and keeps serving", async () => {
  const { call, client } = await connectLocalToolsMcp();
  const result = await call("read_bytes", malformedRead);
  expect(parseMcpToolError(result)).toMatchObject({
    error: {
      code: "invalid_request",
      recovery: { kind: "inspect_input_contract", operation: "read_bytes" },
      details: {
        issues: readIssues,
      },
    },
  });
  await expect(client.ping()).resolves.toBeDefined();
});

mcpTest(
  "retains mixed field diagnostics without repeating custom guidance",
  async ({ mcp }) => {
    const info = { name: "custom-issues", version: "1" };
    const server = new EvidenceMcpServer(
      info,
      { capabilities: {} },
      undefined,
      createToolResultDelivery(4096),
    );
    const inputSchema = z.strictObject({
      first: z.string().regex(/^a$/u, "first correction"),
      second: z.string().regex(/^b$/u, "second correction"),
      count: z.number(),
    });
    server.registerTool("custom_issues", { inputSchema }, async () => ({
      content: [{ type: "text", text: "unexpected dispatch" }],
    }));
    const client = await mcp.connect(server);
    const argumentsValue = {
      first: "wrong",
      second: "wrong",
      count: "wrong",
      extra: true,
    };
    const parsed = inputSchema.safeParse(argumentsValue);
    if (parsed.success) throw new Error("expected invalid input");
    const countIssue = parsed.error.issues.find(
      (issue) => issue.path[0] === "count",
    );
    if (countIssue === undefined) throw new Error("missing count issue");
    const unknownIssue = parsed.error.issues.find(
      (issue) => issue.code === "unrecognized_keys",
    );
    if (unknownIssue === undefined)
      throw new Error("missing unknown-key issue");
    const result = await client.callTool({
      name: "custom_issues",
      arguments: argumentsValue,
    });
    const error = parseMcpToolError(result).error;
    expect(error.details).toMatchObject({
      issues: [
        {
          path: ["first"],
          reason: "invalid_format",
          message: "first correction",
        },
        {
          path: ["second"],
          reason: "invalid_format",
          message: "second correction",
        },
        {
          path: ["count"],
          reason: "invalid_type",
          expected: "number",
          message: countIssue.message,
        },
        { path: ["extra"], reason: "unknown_argument" },
      ],
    });
    const text = JSON.stringify(error);
    expect(text.split("first correction")).toHaveLength(2);
    expect(text.split("second correction")).toHaveLength(2);
    expect(error.message.split(unknownIssue.message)).toHaveLength(2);
  },
);

mcpTest(
  "attributes messages to literal field names even when the SDK renders an ambiguous path",
  async ({ mcp }) => {
    const server = new EvidenceMcpServer(
      { name: "literal-fields", version: "1" },
      { capabilities: {} },
      undefined,
      createToolResultDelivery(4096),
    );
    const inputSchema = z.object({
      " a.b": z.string({ error: "literal field" }),
      " a": z.object({ b: z.string({ error: "nested field" }) }),
    });
    server.registerTool("literal_fields", { inputSchema }, () => {
      throw new Error("Invalid input reached tool execution");
    });
    const client = await mcp.connect(server);
    const result = await client.callTool({
      name: "literal_fields",
      arguments: { " a.b": false, " a": { b: false } },
    });
    const { error } = parseMcpToolError(result);
    expect(error.details?.issues).toMatchObject([
      { path: [" a.b"], message: "literal field" },
      { path: [" a", "b"], message: "nested field" },
    ]);
    expect(error.message).not.toContain("literal field");
    expect(error.message).not.toContain("nested field");
  },
);

mcpTest(
  "counts asynchronous input validation as an in-flight request and dispatches only parsed arguments",
  async ({ mcp }) => {
    const server = new EvidenceMcpServer(
      { name: "input-drain", version: "1" },
      { capabilities: {} },
      undefined,
      createToolResultDelivery(4096),
    );
    server.enableRequestTracking();
    const parsing = phaseGate();
    const inputSchema = z
      .strictObject({ label: z.string().trim() })
      .refine(async () => {
        await parsing.hold();
        return true;
      });
    const labels: string[] = [];
    server.registerTool("read_label", { inputSchema }, ({ label }) => {
      labels.push(label);
      return { content: [{ type: "text", text: label }] };
    });
    const client = await mcp.connect(server);
    const pending = client.callTool({
      name: "read_label",
      arguments: { label: "  ready  " },
    });
    try {
      await parsing.reached(pending, "held input validation");
      expect(labels).toEqual([]);
      expect(await server.drainRequests(0)).toBe(false);
    } finally {
      parsing.release();
      await pending;
    }
    expect(labels).toEqual(["ready"]);
    expect(await server.drainRequests(0)).toBe(true);
  },
);

mcpTest(
  "honors a Standard Schema validator and preserves its issue paths",
  async ({ mcp }) => {
    const server = new EvidenceMcpServer(
      { name: "standard-schema", version: "1" },
      { capabilities: {} },
      undefined,
      createToolResultDelivery(4096),
    );
    const projection = () => ({
      type: "object",
      properties: { name: { type: "string" } },
    });
    const received: unknown[] = [];
    const inputSchema: StandardSchemaWithJSON = {
      "~standard": {
        version: 1,
        vendor: "fixture",
        jsonSchema: { input: projection, output: projection },
        validate: (value) => {
          received.push(value);
          if (
            typeof value === "object" &&
            value !== null &&
            "name" in value &&
            typeof value.name === "string"
          )
            return { value: { name: value.name.trim() } };
          return {
            issues: [{ message: "Enter a name", path: [{ key: "name" }] }],
          };
        },
      },
    };
    const dispatched: unknown[] = [];
    server.registerTool("read_label", { inputSchema }, (args) => {
      dispatched.push(args);
      return { content: [{ type: "text", text: "read" }] };
    });
    const client = await mcp.connect(server);
    const result = await client.callTool({
      name: "read_label",
      arguments: { name: false },
    });
    expect(parseMcpToolError(result).error.details?.issues).toEqual([
      { path: [], reason: "invalid_value", message: "name: Enter a name" },
    ]);
    const valid = await client.callTool({
      name: "read_label",
      arguments: { name: "  label " },
    });
    expect(valid.isError).not.toBe(true);
    expect(dispatched).toEqual([{ name: "label" }]);
    expect(received).toEqual([{ name: false }, { name: "  label " }]);
  },
);

mcpTest(
  "does not dispatch a cancelled request after validation completes",
  async ({ mcp }) => {
    const server = new EvidenceMcpServer(
      { name: "cancel-validation", version: "1" },
      { capabilities: {} },
      undefined,
      createToolResultDelivery(4096),
    );
    server.enableRequestTracking();
    const parsing = phaseGate();
    const inputSchema = z.strictObject({}).refine(async () => {
      await parsing.hold();
      return true;
    });
    const calls: string[] = [];
    server.registerTool("read_label", { inputSchema }, () => {
      calls.push("executed");
      return { content: [] };
    });
    const client = await mcp.connect(server);
    const pending = client
      .callTool({ name: "read_label", arguments: {} })
      .catch(() => undefined);
    try {
      await parsing.reached(pending, "input validation before disconnect");
      await client.close();
      await pending;
      expect(await server.drainRequests(0)).toBe(false);
    } finally {
      parsing.release();
      await pending;
    }
    expect(await server.drainRequests()).toBe(true);
    expect(calls).toEqual([]);
  },
);

mcpTest(
  "does not classify a thrown validator failure by its wording",
  async ({ mcp }) => {
    const server = new EvidenceMcpServer(
      { name: "validation-error", version: "1" },
      { capabilities: {} },
      undefined,
      createToolResultDelivery(4096),
    );
    const text =
      "Input validation error: Invalid arguments for tool read_label: upstream failure";
    const inputSchema = z.strictObject({ label: z.string() }).refine(() => {
      throw new Error(text);
    });
    server.registerTool("read_label", { inputSchema }, () => {
      throw new Error("Unexpected dispatch");
    });
    const client = await mcp.connect(server);
    const result = await client.callTool({
      name: "read_label",
      arguments: { label: "ready" },
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text }]);
  },
);

mcpTest(
  "leaves a handler error alone when its text resembles an SDK refusal",
  async ({ mcp }) => {
    const server = new EvidenceMcpServer(
      { name: "handler-error", version: "1" },
      { capabilities: {} },
      undefined,
      createToolResultDelivery(4096),
    );
    const text =
      "Input validation error: Invalid arguments for tool echo_error: upstream failure";
    server.registerTool("echo_error", { inputSchema: z.object({}) }, () => ({
      isError: true,
      content: [{ type: "text", text }],
    }));
    const client = await mcp.connect(server);
    const result = await client.callTool({ name: "echo_error", arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text }]);
  },
);

mcpTest(
  "keeps same-path union and independent issues attributed to their producers",
  async ({ mcp }) => {
    const info = { name: "issue-producer", version: "1" };
    const server = new EvidenceMcpServer(
      info,
      { capabilities: {} },
      undefined,
      createToolResultDelivery(4096),
    );
    const inputSchema = z.intersection(
      z.object({
        a: z.union([z.object({ x: z.string() }), z.object({ x: z.number() })]),
      }),
      z.object({ a: z.object({ x: z.array(z.string()) }) }),
    );
    server.registerTool("overlapping_issues", { inputSchema }, async () => ({
      content: [{ type: "text", text: "unexpected dispatch" }],
    }));
    const client = await mcp.connect(server);
    const input = { a: { x: false } };
    const parsed = inputSchema.safeParse(input);
    if (parsed.success) throw new Error("expected invalid input");
    const rawArrayIssue = parsed.error.issues.find(
      (issue) => issue.code === "invalid_type",
    );
    if (rawArrayIssue === undefined) throw new Error("missing array issue");
    const result = await client.callTool({
      name: "overlapping_issues",
      arguments: input,
    });
    const error = parseMcpToolError(result).error;
    const issues = error.details?.issues;
    expect(issues).toHaveLength(3);
    expect(issues).toEqual(
      expect.arrayContaining([
        {
          path: ["a", "x"],
          reason: "invalid_type",
          expected: "array",
          message: rawArrayIssue.message,
        },
        { path: ["a", "x"], reason: "invalid_type", expected: "string" },
        { path: ["a", "x"], reason: "invalid_type", expected: "number" },
      ]),
    );
  },
);

mcpTest(
  "discloses when bounded projection cannot retain raw SDK field details",
  async ({ mcp }) => {
    const info = { name: "bounded-issues", version: "1" };
    const server = new EvidenceMcpServer(
      info,
      { capabilities: {} },
      undefined,
      createToolResultDelivery(4096),
    );
    const sdkServer = new McpServer(info);
    const branches = Array.from({ length: 256 }, (_, index) =>
      z.object({ [`field_${String(index)}`]: z.string() }),
    );
    const cases = [
      {
        name: "bounded_issues",
        inputSchema: z.object({ value: z.union(branches) }),
        arguments: { value: {} },
      },
      {
        name: "long_key",
        inputSchema: z.strictObject({}),
        arguments: { [`key_${"x".repeat(1600)}`]: true },
      },
    ];
    const unexpectedDispatch = () => {
      throw new Error("Invalid input reached tool execution");
    };
    for (const { name, inputSchema } of cases) {
      server.registerTool(name, { inputSchema }, unexpectedDispatch);
      sdkServer.registerTool(name, { inputSchema }, unexpectedDispatch);
    }
    const client = await mcp.connect(server);
    const sdkClient = await mcp.connect(sdkServer);

    for (const { name, arguments: input } of cases) {
      const [result, original] = await Promise.all([
        client.callTool({ name, arguments: input }),
        sdkClient.callTool({ name, arguments: input }),
      ]);
      const sdkText = original.content.find(
        (item) => item.type === "text",
      )?.text;
      const prefix = `Input validation error: Invalid arguments for tool ${name}: `;
      if (sdkText === undefined || !sdkText.startsWith(prefix))
        throw new Error(`Expected the SDK's argument diagnostic for ${name}`);
      const diagnostic = sdkText.slice(prefix.length);
      expect(diagnostic, name).not.toBe("");

      const { error } = parseMcpToolError(result);
      expect(error, name).toMatchObject({
        code: "invalid_request",
        details: {
          issues: [
            {
              path: [],
              reason: "invalid_value",
              message: diagnostic,
              observed: { field_details: "omitted" },
            },
          ],
        },
      });
      expect(error.message, name).not.toContain(diagnostic);
    }
    await expect(client.ping()).resolves.toBeDefined();
  },
);
