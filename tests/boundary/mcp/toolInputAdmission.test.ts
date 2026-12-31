import type { CallToolResult } from "@modelcontextprotocol/server";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/server";
import { describe, expect } from "vitest";
import { z } from "zod";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";

import { TOOL_CONTRACTS } from "../../../src/contracts/toolContracts.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { toolRegistrationOptions } from "../../../src/server/toolRegistrationOptions.js";

const createServer = (): EvidenceMcpServer =>
  new EvidenceMcpServer(
    { name: "tool-input-admission-test", version: "0" },
    { capabilities: {} },
    undefined,
    createToolResultDelivery(STDIO_DEFAULT_MAX_BUFFER_SIZE),
  );

describe("catalog-wide MCP input admission", () => {
  mcpTest(
    "rejects unknown root keys before dispatch with the advertised presentation",
    async ({ mcp }) => {
      const server = createServer();
      const dispatches = new Map<string, number>();
      for (const contract of TOOL_CONTRACTS) {
        server.registerTool(
          contract.name,
          toolRegistrationOptions(contract),
          async (): Promise<CallToolResult> => {
            dispatches.set(
              contract.name,
              (dispatches.get(contract.name) ?? 0) + 1,
            );
            return {
              content: [{ type: "text", text: "sentinel handler reached" }],
              isError: true,
            };
          },
        );
      }

      const client = await mcp.connect(server, {
        name: "tool-input-admission-test",
        version: "0",
      });

      expect(TOOL_CONTRACTS.length).toBeGreaterThan(0);
      for (const contract of TOOL_CONTRACTS) {
        const input = {
          ...contract.examples[0]?.input,
          __rea_unknown_admission_probe__: true,
        };
        expect(contract.inputSchema.safeParse(input).success).toBe(false);

        const result = await client.callTool({
          name: contract.name,
          arguments: input,
        });
        expect(result.isError, contract.name).toBe(true);
        expect(
          parseMcpToolError(result).error.details,
          contract.name,
        ).toMatchObject({
          issues: expect.arrayContaining([
            expect.objectContaining({
              path: ["__rea_unknown_admission_probe__"],
              reason: "unknown_argument",
            }),
          ]),
        });
        expect(dispatches.has(contract.name), contract.name).toBe(false);
      }

      const firstWithExample = TOOL_CONTRACTS.find(
        (contract) => contract.examples[0] !== undefined,
      );
      const liveExample = firstWithExample?.examples[0];
      if (firstWithExample === undefined || liveExample === undefined)
        throw new Error(
          "No canonical example is available for the liveness check",
        );
      const live = await client.callTool({
        name: firstWithExample.name,
        arguments: liveExample.input,
      });
      expect(live.isError).toBe(true);
      expect(dispatches.get(firstWithExample.name)).toBe(1);
    },
  );
});

mcpTest(
  "suggests arguments from each registered input contract",
  async ({ mcp }) => {
    const server = createServer();
    for (const contract of TOOL_CONTRACTS)
      server.registerTool(
        contract.name,
        toolRegistrationOptions(contract),
        async (): Promise<CallToolResult> => ({ content: [] }),
      );
    const client = await mcp.connect(server, {
      name: "argument-recovery",
      version: "0",
    });
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(TOOL_CONTRACTS.length);
    const pairs = [
      ["address", "procedure"],
      ["procedure", "address"],
      ["query", "pattern"],
      ["pattern", "query"],
      ["next_cursor", "cursor"],
    ] as const;
    const checked = new Set<string>();
    for (const { name, inputSchema } of tools) {
      const fields = inputSchema.properties;
      if (fields === undefined) continue;
      for (const [given, expected] of pairs) {
        const target = fields[expected];
        if (
          Object.hasOwn(fields, given) ||
          !isRecord(target) ||
          target.type !== "string"
        )
          continue;
        const result = await client.callTool({
          name,
          arguments: { [given]: "entry" },
        });
        const { error } = parseMcpToolError(result);
        const symbolFilter = fields.symbol;
        if (
          given === "procedure" &&
          isRecord(symbolFilter) &&
          symbolFilter.type === "string"
        ) {
          expect(error.details).toMatchObject({
            issues: expect.arrayContaining([
              { path: [given], reason: "unknown_argument" },
            ]),
          });
          expect(error.details, name).not.toMatchObject({
            issues: expect.arrayContaining([
              expect.objectContaining({ path: [given], expected }),
            ]),
          });
          expect(error.remediation.action, name).not.toContain("Use 'address'");
          continue;
        }
        expect(error.details, name).toMatchObject({
          issues: expect.arrayContaining([
            expect.objectContaining({
              path: [given],
              reason: "unknown_argument",
              expected,
            }),
          ]),
        });
        expect(error.remediation.action, name).toContain(expected);
        checked.add(given);
      }
    }
    expect(checked).toEqual(new Set(pairs.map(([given]) => given)));
    for (const args of [
      { cursor: "first", next_cursor: "second" },
      { next_cursor: null },
      { next_cursor: "" },
      { next_cursor: 1 },
      { next_cursor: "x".repeat(4097) },
    ]) {
      const refusal = parseMcpToolError(
        await client.callTool({
          name: "search_guidance",
          arguments: { query: "module", ...args },
        }),
      ).error;
      expect(refusal.details).toHaveProperty("issues", [
        { path: ["next_cursor"], reason: "unknown_argument" },
      ]);
      expect(refusal.remediation.action).not.toContain("Use 'cursor'");
    }
    for (const next_offset of [0, 20]) {
      const { error } = parseMcpToolError(
        await client.callTool({
          name: "list_unknowns",
          arguments: { next_offset },
        }),
      );
      expect(error.details).toMatchObject({
        issues: [
          {
            path: ["next_offset"],
            reason: "unknown_argument",
            expected: "offset",
          },
        ],
      });
      expect(error.remediation.action).toContain("Use 'offset'");
    }
    for (const [name, args] of [
      ["list_unknowns", { offset: 0, next_offset: 20 }],
      ["list_unknowns", { next_offset: null }],
      ["list_unknowns", { next_offset: "20" }],
      ["list_unknowns", { next_offset: -1 }],
      ["list_unknowns", { next_offset: 1.5 }],
      ["list_unknowns", { next_offset: Number.MAX_SAFE_INTEGER + 1 }],
      ["search_guidance", { query: "module", next_offset: 20 }],
    ] as const) {
      const { error } = parseMcpToolError(
        await client.callTool({ name, arguments: args }),
      );
      expect(error.details, JSON.stringify(args)).toHaveProperty("issues", [
        { path: ["next_offset"], reason: "unknown_argument" },
      ]);
      expect(error.remediation.action, JSON.stringify(args)).not.toContain(
        "Use 'offset'",
      );
    }
    for (const [name, args, given, expected] of [
      [
        "inspect_sqlite_database",
        { path: "/artifacts/database.sqlite", next_row_offset: 0 },
        "next_row_offset",
        "row_offset",
      ],
      [
        "inspect_sqlite_database",
        { path: "/artifacts/database.sqlite", next_row_offset: 20 },
        "next_row_offset",
        "row_offset",
      ],
      [
        "inspect_jvm_debug_metadata",
        { path: "/artifacts/Example.class", next_method_offset: 16 },
        "next_method_offset",
        "method_offset",
      ],
    ] as const) {
      const { error } = parseMcpToolError(
        await client.callTool({ name, arguments: args }),
      );
      expect(error.details, name).toMatchObject({
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: [given],
            reason: "unknown_argument",
            expected,
          }),
        ]),
      });
      expect(error.remediation.action, name).toContain(`Use '${expected}'`);
    }
    for (const [name, args, given, expected] of [
      [
        "inspect_sqlite_database",
        {
          path: "/artifacts/database.sqlite",
          row_offset: 0,
          next_row_offset: 20,
        },
        "next_row_offset",
        "row_offset",
      ],
      [
        "inspect_sqlite_database",
        { path: "/artifacts/database.sqlite", next_row_offset: null },
        "next_row_offset",
        "row_offset",
      ],
      [
        "inspect_sqlite_database",
        { path: "/artifacts/database.sqlite", next_row_offset: "20" },
        "next_row_offset",
        "row_offset",
      ],
      [
        "inspect_sqlite_database",
        { path: "/artifacts/database.sqlite", next_row_offset: -1 },
        "next_row_offset",
        "row_offset",
      ],
      [
        "inspect_sqlite_database",
        { path: "/artifacts/database.sqlite", next_row_offset: 1.5 },
        "next_row_offset",
        "row_offset",
      ],
      [
        "inspect_jvm_debug_metadata",
        {
          path: "/artifacts/Example.class",
          method_offset: 0,
          next_method_offset: 16,
        },
        "next_method_offset",
        "method_offset",
      ],
      [
        "inspect_jvm_debug_metadata",
        { path: "/artifacts/Example.class", next_method_offset: 1.5 },
        "next_method_offset",
        "method_offset",
      ],
    ] as const) {
      const { error } = parseMcpToolError(
        await client.callTool({ name, arguments: args }),
      );
      expect(error.details, JSON.stringify(args)).toMatchObject({
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: [given],
            reason: "unknown_argument",
          }),
        ]),
      });
      expect(error.remediation.action, JSON.stringify(args)).not.toContain(
        `Use '${expected}'`,
      );
    }
    const structured = parseMcpToolError(
      await client.callTool({
        name: "trace_javascript_semantics",
        arguments: { pattern: "entry" },
      }),
    ).error;
    expect(structured.details).toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: ["pattern"],
          reason: "unknown_argument",
          expected: "query",
          message: expect.stringMatching(/object.*seed.*direction/),
        }),
      ]),
    });
    expect(structured.remediation.action).toMatch(/query.*seed.*direction/);
  },
);

mcpTest(
  "uses the current shape even when a tool name is familiar",
  async ({ mcp }) => {
    const server = createServer();
    const ok = async (): Promise<CallToolResult> => ({ content: [] });
    server.registerTool(
      "list_unknowns",
      {
        inputSchema: z.strictObject({ offset: z.int().positive().optional() }),
      },
      ok,
    );
    server.registerTool(
      "list_labels",
      { inputSchema: z.strictObject({ address: z.string().optional() }) },
      ok,
    );
    server.registerTool(
      "read_bytes",
      {
        inputSchema: z.strictObject({
          offset: z.number().optional(),
          detail: z.string().optional(),
        }),
      },
      ok,
    );
    server.registerTool(
      "search_guidance",
      {
        inputSchema: z.strictObject({
          detail: z.string().optional(),
          query: z.strictObject({ term: z.string() }).optional(),
        }),
      },
      ok,
    );
    server.registerTool(
      "search_strings",
      {
        inputSchema: z.strictObject({
          detail: z.string().optional(),
          pattern: z.string().optional(),
          input: z.strictObject({}),
        }),
      },
      ok,
    );
    server.registerTool(
      "trace_javascript_semantics",
      { inputSchema: z.strictObject({ query: z.string().optional() }) },
      ok,
    );
    server.registerTool(
      "search_instructions",
      { inputSchema: z.strictObject({ pattern: z.string().optional() }) },
      ok,
    );
    const client = await mcp.connect(server, {
      name: "argument-shapes",
      version: "0",
    });
    for (const [name, given, expected] of [
      ["trace_javascript_semantics", "pattern", "query"],
      ["search_instructions", "query", "pattern"],
    ] as const) {
      const error = parseMcpToolError(
        await client.callTool({
          name,
          arguments: { [given]: "entry" },
        }),
      ).error;
      expect.soft(error.details, name).toEqual(
        expect.objectContaining({
          issues: [
            {
              path: [given],
              reason: "unknown_argument",
              expected,
              message: expect.stringContaining(expected),
            },
          ],
        }),
      );
      expect.soft(error.remediation.action, name).toContain(expected);
      expect.soft(error.remediation.action, name).toContain(given);
      expect.soft(error.remediation.action, name).not.toMatch(/seed|mnemonic/);
    }
    const inspect = async (name: string, args: Record<string, unknown>) =>
      parseMcpToolError(await client.callTool({ name, arguments: args })).error
        .details;
    expect(await inspect("list_unknowns", { next_offset: 1 })).toMatchObject({
      issues: [
        {
          path: ["next_offset"],
          reason: "unknown_argument",
          expected: "offset",
        },
      ],
    });
    expect(await inspect("list_labels", { procedure: "name" })).toMatchObject({
      issues: [{ path: ["procedure"], expected: "address" }],
    });
    for (const [name, args, path] of [
      ["list_labels", { address: "here", procedure: "name" }, ["procedure"]],
      ["list_unknowns", { next_offset: 0 }, ["next_offset"]],
      ["read_bytes", { procedure: "init" }, ["procedure"]],
      ["search_guidance", { pattern: "abc" }, ["pattern"]],
      ["search_strings", { input: { query: "abc" } }, ["input", "query"]],
    ] as const) {
      expect(await inspect(name, args), name).toEqual(
        expect.objectContaining({
          issues: [{ path, reason: "unknown_argument" }],
        }),
      );
    }
  },
);
