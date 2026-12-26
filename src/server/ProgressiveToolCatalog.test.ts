import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  DISCOVER_TOOLS,
  DISCOVERY_REFRESH_GUIDANCE,
} from "../contracts/catalog/catalogDiscovery.js";
import { EvidenceMcpServerCore } from "./EvidenceMcpServerCore.js";
import { ToolResultDelivery } from "./ToolResultDelivery.js";
import * as jsonSerialization from "../domain/jsonSerialization.js";
import { parseMcpToolError } from "../../tests/fixtures/mcpToolError.js";
import { observeToolCall } from "../../tests/support/mcpToolCallObserver.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const connect = async (
  options: {
    replyBytes?: number;
    bulk?: boolean;
    extraTools?: Array<{ name: string; description: string }>;
  } = {},
) => {
  const bulkNames = options.bulk
    ? Array.from(
        { length: 20 },
        (_, index) => `bulk_${String(index).padStart(2, "0")}`,
      )
    : [];
  const extraTools = options.extraTools ?? [];
  const server = new EvidenceMcpServerCore(
    { name: "catalog-test", version: "1" },
    { capabilities: {} },
    undefined,
    new ToolResultDelivery(options.replyBytes ?? 1024 * 1024),
    undefined,
    undefined,
    {
      counts: {
        cli_commands: 0,
        mcp_tools: 3 + bulkNames.length + extraTools.length,
        mcp_prompts: 0,
      },
      digests: {
        tools_sha256: "tools",
        prompts_sha256: "prompts",
        combined_sha256: "combined",
      },
    },
  );
  const forbidden = vi.fn();
  const register = (name: string) =>
    server.registerTool(
      name,
      {
        description: `${name} SQLite database inspection`,
        inputSchema: name.startsWith("bulk_")
          ? z.strictObject({
              payload: z.string().describe("schema guidance ".repeat(64)),
            })
          : z.strictObject({}),
      },
      () => {
        if (name === "excluded_sqlite") forbidden();
        return { content: [] };
      },
    );
  const session = register("binary_session");
  const alpha = register("alpha_sqlite");
  register("beta_sqlite");
  register("excluded_sqlite").disable();
  for (const name of bulkNames) register(name);
  for (const extra of extraTools) {
    server.registerTool(
      extra.name,
      { description: extra.description, inputSchema: z.strictObject({}) },
      () => ({ content: [] }),
    );
  }
  server.enableProgressiveCatalog();
  const client = new Client({ name: "catalog-test-client", version: "1" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  cleanup.push(
    () => server.close(),
    () => client.close(),
  );
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const changed = vi.fn();
  client.setNotificationHandler("notifications/tools/list_changed", changed);
  const discover = (args: Record<string, unknown>) =>
    client.callTool({ name: "discover_tools", arguments: args });
  return {
    server,
    client,
    changed,
    discover,
    forbidden,
    bulkNames,
    session,
    alpha,
  };
};

it("bounds both discovery refusals, then loads the same inventory in fitting pages", async () => {
  const replyBytes = 8 * 1024;
  const f = await connect({ replyBytes, bulk: true });
  const initial = await f.client.listTools();
  for (const { args, error } of [
    {
      args: { query: "bulk", limit: 20 },
      error: {
        remediation: { action: expect.stringContaining("Reduce limit") },
        details: {
          reported_limits: { constraint: "receive-buffer" },
          limit: {
            control_kind: "environment",
            environment: "REA_MCP_MAX_RESPONSE_BYTES",
            effective_value: replyBytes,
            unit: "bytes",
            applies_at: "next_startup",
          },
        },
      },
    },
    {
      args: { names: ["unknown".repeat(4096)] },
      error: {
        details: {
          reported_limits: { original_error_code: "invalid_request" },
        },
      },
    },
  ]) {
    const refused = await f.discover(args);
    expect(parseMcpToolError(refused)).toMatchObject({
      error: { code: "resource_constraint", ...error },
    });
    expect(Buffer.byteLength(JSON.stringify(refused))).toBeLessThanOrEqual(
      replyBytes - 1024,
    );
    expect(await f.client.listTools()).toEqual(initial);
    expect(f.changed).not.toHaveBeenCalled();
  }
  const preview = await f.discover({ query: "bulk", limit: 19, load: false });
  expect(preview.isError).not.toBe(true);
  expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThanOrEqual(
    replyBytes - 1024,
  );
  const candidates = DISCOVER_TOOLS.outputSchema.parse(
    preview.structuredContent,
  );
  expect(candidates).toMatchObject({
    loaded_count: initial.tools.length,
    total_matches: f.bulkNames.length,
    next_offset: 19,
  });
  expect(candidates.tools.map(({ name }) => name)).toEqual(
    f.bulkNames.slice(0, 19),
  );
  expect(
    candidates.tools.every((tool) => !Object.hasOwn(tool, "input_schema")),
  ).toBe(true);
  expect(await f.client.listTools()).toEqual(initial);
  expect(f.changed).not.toHaveBeenCalled();

  const pageSize = 3;
  for (let offset = 0; offset < f.bulkNames.length; offset += pageSize) {
    const result = await f.discover({ query: "bulk", limit: pageSize, offset });
    expect(result.isError).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
      replyBytes - 1024,
    );
    const page = DISCOVER_TOOLS.outputSchema.parse(result.structuredContent);
    const names = f.bulkNames.slice(offset, offset + pageSize);
    const end = offset + names.length;
    expect(page).toMatchObject({
      total_matches: f.bulkNames.length,
      next_offset: end < f.bulkNames.length ? end : null,
      loaded_count: initial.tools.length + end,
      tools: names.map((name) => ({ name })),
    });
    const text = result.content.find((part) => part.type === "text")?.text;
    expect(JSON.parse(text ?? "null")).toEqual(page);

    const advertised = (await f.client.listTools()).tools;
    expect(advertised.map(({ name }) => name).sort()).toEqual(
      [
        ...initial.tools.map(({ name }) => name),
        ...f.bulkNames.slice(0, end),
      ].sort(),
    );
    for (const tool of page.tools)
      expect(
        advertised.find(({ name }) => name === tool.name)?.inputSchema,
      ).toEqual(tool.input_schema);
  }
  expect(f.changed).toHaveBeenCalledTimes(
    Math.ceil(f.bulkNames.length / pageSize),
  );
});

it("keeps browse pages alphabetical across exact and keyword discovery", async () => {
  const { discover } = await connect({
    extraTools: [{ name: "aardvark", description: "An extra tool" }],
  });
  const browse = async (args: Record<string, unknown>) =>
    DISCOVER_TOOLS.outputSchema.parse((await discover(args)).structuredContent);

  const first = await browse({ limit: 2 });
  expect(first.tools.map(({ name }) => name)).toEqual([
    "aardvark",
    "alpha_sqlite",
  ]);
  expect(first.next_offset).toBe(2);

  await browse({ names: ["beta_sqlite"] });
  await browse({ query: "sqlite" });
  const last = await browse({ query: "  ", limit: 2, offset: 2 });
  expect(last.tools.map(({ name }) => name)).toEqual([
    "beta_sqlite",
    "binary_session",
  ]);
  expect(last.total_matches).toBe(4);
  expect(last.next_offset).toBeNull();
});

it("batches visibility changes, pages searches, and keeps excluded tools outside discovery", async () => {
  const f = await connect();
  const first = await f.discover({ query: "sqlite", limit: 1 });
  expect(first.structuredContent).toMatchObject({
    inventory_count: 4,
    loaded_count: 3,
    total_matches: 3,
    next_offset: 1,
    tools: [{ name: "alpha_sqlite" }],
  });
  expect(f.changed).toHaveBeenCalledTimes(1);
  const next = await f.discover({ query: "sqlite", offset: 1, limit: 2 });
  expect(next.structuredContent).toMatchObject({
    loaded_count: 4,
    next_offset: null,
    tools: [{ name: "beta_sqlite" }, { name: "binary_session" }],
  });
  expect(f.changed).toHaveBeenCalledTimes(2);
  await f.discover({ names: ["alpha_sqlite", "beta_sqlite"] });
  expect(f.changed).toHaveBeenCalledTimes(2);
  expect((await f.discover({ names: ["excluded_sqlite"] })).isError).toBe(true);
  await expect(
    f.client.callTool({ name: "excluded_sqlite", arguments: {} }),
  ).rejects.toThrow("disabled");
  expect(f.forbidden).not.toHaveBeenCalled();
});

it("loads exact names atomically and emits one notification for a batch", async () => {
  const f = await connect();
  expect(
    (await f.discover({ names: ["alpha_sqlite", "missing"] })).isError,
  ).toBe(true);
  expect((await f.client.listTools()).tools.map(({ name }) => name)).toEqual([
    "binary_session",
    "discover_tools",
  ]);
  expect(f.changed).not.toHaveBeenCalled();
  const result = await f.discover({
    names: ["beta_sqlite", "alpha_sqlite", "alpha_sqlite"],
  });
  expect(result.structuredContent).toMatchObject({
    tools: [{ name: "beta_sqlite" }, { name: "alpha_sqlite" }],
    total_matches: 2,
  });
  expect(f.changed).toHaveBeenCalledTimes(1);
});

it("accepts its own advertised name like an already-loaded tool", async () => {
  const f = await connect();
  const advertised = (await f.client.listTools()).tools.find(
    ({ name }) => name === "discover_tools",
  );
  const self = await f.discover({ names: ["discover_tools"] });
  expect(self.isError).not.toBe(true);
  expect(advertised?.description).toContain(DISCOVERY_REFRESH_GUIDANCE);
  expect(
    DISCOVER_TOOLS.outputSchema.parse(self.structuredContent).next_step,
  ).toContain(DISCOVERY_REFRESH_GUIDANCE);
  expect(self.structuredContent).toMatchObject({
    inventory_count: 4,
    loaded_count: 2,
    total_matches: 1,
    tools: [{ name: "discover_tools", input_schema: advertised?.inputSchema }],
  });
  expect(f.changed).not.toHaveBeenCalled();
  expect(
    (await f.discover({ names: ["discover_tools", "missing"] })).isError,
  ).toBe(true);
  expect(f.changed).not.toHaveBeenCalled();
  const mixed = await f.discover({ names: ["alpha_sqlite", "discover_tools"] });
  expect(mixed.structuredContent).toMatchObject({
    loaded_count: 3,
    tools: [{ name: "alpha_sqlite" }, { name: "discover_tools" }],
  });
  expect((await f.client.listTools()).tools.map(({ name }) => name)).toEqual([
    "binary_session",
    "alpha_sqlite",
    "discover_tools",
  ]);
  expect(f.changed).toHaveBeenCalledTimes(1);
});

it("keeps cold tools hidden when their discovery load is cancelled", async () => {
  const { client, alpha, changed, discover } = await connect();
  const initial = await client.listTools();
  const request = {
    name: "discover_tools",
    arguments: { names: ["alpha_sqlite", "beta_sqlite"] },
  };
  const controller = new AbortController();
  const reason = new Error("stop after projecting the first cold tool schema");
  const schema = alpha.inputSchema?.["~standard"].jsonSchema;
  if (schema === undefined) throw new Error("Missing cold tool input schema");
  const project = schema.input.bind(schema);
  const projected = vi
    .spyOn(schema, "input")
    .mockImplementationOnce((options) => {
      const result = project(options);
      queueMicrotask(() => controller.abort(reason));
      return result;
    });
  const observed = observeToolCall(request.name, { kind: "none" });
  try {
    await expect(
      client.callTool(request, { signal: controller.signal }),
    ).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    const serverSide = new Promise<never>(() => undefined);
    await observed.cancelled(serverSide, "catalog load cancellation");
    await observed.settled(serverSide, "cancelled catalog discovery");
    expect(projected).toHaveBeenCalledTimes(1);
    const after = await client.listTools();
    expect({
      visible: after.tools.map(({ name }) => name).sort(),
      notifications: changed.mock.calls.length,
    }).toEqual({
      visible: initial.tools.map(({ name }) => name).sort(),
      notifications: 0,
    });
    expect(after).toEqual(initial);
    expect(observed.replies).toEqual([]);
  } finally {
    controller.abort();
    observed.restore();
    projected.mockRestore();
  }

  const retried = await discover(request.arguments);
  expect(retried.isError, JSON.stringify(retried.content)).not.toBe(true);
  const page = DISCOVER_TOOLS.outputSchema.parse(retried.structuredContent);
  const advertised = (await client.listTools()).tools;
  expect(page.loaded_count).toBe(advertised.length);
  expect(page.loaded_count).toBe(initial.tools.length + 2);
  expect(page.tools.map(({ name }) => name)).toEqual(request.arguments.names);
  for (const tool of page.tools)
    expect(
      advertised.find(({ name }) => name === tool.name)?.inputSchema,
    ).toEqual(tool.input_schema);
  expect(changed).toHaveBeenCalledTimes(1);
});

it("keeps cold tools hidden when discovery is cancelled during reply encoding", async () => {
  const { client, alpha, changed, discover } = await connect();
  const initial = await client.listTools();
  const request = {
    name: "discover_tools",
    arguments: { names: ["alpha_sqlite"] },
  };
  const controller = new AbortController();
  const reason = new Error("stop during discovery reply encoding");
  const serialize = jsonSerialization.jsonParts;
  let discoveryEncodes = 0;
  const serialization = vi
    .spyOn(jsonSerialization, "jsonParts")
    .mockImplementation((value) => {
      if (
        typeof value === "object" &&
        value !== null &&
        "profile" in value &&
        value.profile === "hot-cold" &&
        ++discoveryEncodes === 1
      )
        setImmediate(() => controller.abort(reason));
      return serialize(value);
    });
  const observed = observeToolCall(request.name, { kind: "none" });
  try {
    const outcome: unknown = await client
      .callTool(request, { signal: controller.signal })
      .catch((cause: unknown) => cause);
    expect(alpha.enabled).toBe(false);
    expect(outcome).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    const serverSide = new Promise<never>(() => undefined);
    await observed.cancelled(serverSide, "discovery encoding cancellation");
    await observed.settled(serverSide, "cancelled discovery encoding");
    expect(discoveryEncodes).toBe(1);
    expect(await client.listTools()).toEqual(initial);
    expect(changed).not.toHaveBeenCalled();
    expect(observed.replies).toEqual([]);
  } finally {
    controller.abort();
    observed.restore();
    serialization.mockRestore();
  }

  const retried = await discover(request.arguments);
  expect(
    DISCOVER_TOOLS.outputSchema.parse(retried.structuredContent),
  ).toMatchObject({
    loaded_count: initial.tools.length + 1,
    tools: [{ name: "alpha_sqlite" }],
  });
  expect(changed).toHaveBeenCalledTimes(1);
});

it("reports current loaded totals when discovery loads overlap", async () => {
  const { client, changed, discover } = await connect();
  const initial = await client.listTools();
  const responses = await Promise.all([
    discover({ names: ["alpha_sqlite"] }),
    discover({ names: ["beta_sqlite"] }),
  ]);
  const totals = responses.map((response) => {
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    return DISCOVER_TOOLS.outputSchema.parse(response.structuredContent)
      .loaded_count;
  });
  expect(totals.sort((a, b) => a - b)).toEqual([
    initial.tools.length + 1,
    initial.tools.length + 2,
  ]);
  expect((await client.listTools()).tools).toHaveLength(
    initial.tools.length + 2,
  );
  expect(changed).toHaveBeenCalledTimes(2);
});

it("rejects every malformed discovery without changing visibility", async () => {
  const f = await connect();
  const initial = await f.client.listTools();
  for (const args of [
    { names: [] },
    { names: ["alpha_sqlite"], query: "sqlite" },
    { names: ["alpha_sqlite"], offset: 1 },
    { limit: 21 },
    { offset: -1 },
    { names: ["alpha_sqlite"], extra: true },
  ]) {
    expect((await f.discover(args)).isError, JSON.stringify(args)).toBe(true);
    expect(await f.client.listTools()).toEqual(initial);
    expect(f.changed).not.toHaveBeenCalled();
  }
});

it("ranks name matches ahead of description-only matches and caches projected input schemas", async () => {
  const f = await connect({ bulk: true });
  const first = await f.discover({ query: "sqlite", limit: 3 });
  const firstPage = DISCOVER_TOOLS.outputSchema.parse(first.structuredContent);
  expect(firstPage.tools.map(({ name }) => name)).toEqual([
    "alpha_sqlite",
    "beta_sqlite",
    "binary_session",
  ]);
  const repeat = await f.discover({
    names: ["alpha_sqlite", "bulk_00"],
  });
  const repeatPage = DISCOVER_TOOLS.outputSchema.parse(
    repeat.structuredContent,
  );
  expect(repeatPage.tools[0]?.input_schema).toEqual(
    firstPage.tools[0]?.input_schema,
  );
  expect(repeatPage.loaded_count).toBe(5);
});

it("points unknown tool calls to discover_tools and only suggests currently advertised tools", async () => {
  const f = await connect();
  const callUnknown = async (name: string): Promise<string> => {
    try {
      await f.client.callTool({ name, arguments: {} });
    } catch (error) {
      expect(error).toMatchObject({ code: -32602 });
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error(`expected unknown tool call ${name} to fail`);
  };

  const coldNoMatch = await callUnknown("unknown_decompile");
  expect(coldNoMatch).toContain(
    "Call discover_tools to find and load an in-scope tool, then retry; do not repeat the unknown tool name.",
  );
  expect(coldNoMatch).not.toContain("alpha_sqlite");
  expect(coldNoMatch).not.toContain("excluded_sqlite");
  expect(coldNoMatch).not.toContain("tools/list");

  const coldSqliteQuery = await callUnknown("alpha-sqlite");
  expect(coldSqliteQuery).toContain("call discover_tools");
  expect(coldSqliteQuery).not.toContain("alpha_sqlite");
  expect(coldSqliteQuery).not.toContain("excluded_sqlite");
  expect(coldSqliteQuery).not.toContain("tools/list");

  const hotQuery = await callUnknown("binary-session");
  expect(hotQuery).toContain("Closest advertised tool: binary_session.");
  expect(hotQuery).toContain("call discover_tools");

  const discoveryAlias = await callUnknown("discover-tools");
  expect(discoveryAlias).toContain("Closest advertised tool: discover_tools.");
  expect(discoveryAlias).toContain("call discover_tools");

  expect((await f.discover({ names: ["alpha_sqlite"] })).isError).not.toBe(
    true,
  );
  const loadedQuery = await callUnknown("alpha-sqlite");
  expect(loadedQuery).toContain("Closest advertised tool: alpha_sqlite.");
  expect(loadedQuery).not.toContain("beta_sqlite");
  expect(loadedQuery).not.toContain("excluded_sqlite");

  await expect(
    f.client.callTool({ name: "beta_sqlite", arguments: {} }),
  ).rejects.toThrow("not loaded on this connection");

  await f.client.close();
  await f.server.close();
  const [nextClientTransport, nextServerTransport] =
    InMemoryTransport.createLinkedPair();
  const nextClient = new Client({ name: "catalog-client-2", version: "1" });
  cleanup.push(
    () => nextClient.close(),
    () => f.server.close(),
  );
  await f.server.connect(nextServerTransport);
  await nextClient.connect(nextClientTransport);
  let reconnectMessage = "";
  try {
    await nextClient.callTool({ name: "alpha-sqlite", arguments: {} });
    expect.unreachable("expected unknown tool call after reconnect to fail");
  } catch (error) {
    expect(error).toMatchObject({ code: -32602 });
    reconnectMessage = error instanceof Error ? error.message : String(error);
  }
  expect(reconnectMessage).toContain("call discover_tools");
  expect(reconnectMessage).not.toContain("alpha_sqlite");
});

it("tells a caller that names an unloaded in-scope tool the one call that loads it", async () => {
  const f = await connect();
  const fail = async (name: string): Promise<string> => {
    try {
      await f.client.callTool({ name, arguments: {} });
    } catch (error) {
      expect(error).toMatchObject({ code: -32602 });
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error(`expected ${name} to fail`);
  };

  const description = f.session.description;
  const descriptionRead = vi.fn(() => description);
  Object.defineProperty(f.session, "description", {
    get: descriptionRead,
    configurable: true,
  });
  const unloaded = await fail("alpha_sqlite");
  expect(unloaded).toContain(
    'MCP tool alpha_sqlite is in scope but not loaded on this connection. Call discover_tools with names: ["alpha_sqlite"] to load it',
  );
  const excluded = await fail("excluded_sqlite");
  expect(excluded).toContain("disabled");
  expect(excluded).not.toContain("discover_tools");
  expect(descriptionRead).not.toHaveBeenCalled();
  expect(await fail("binary-session")).toContain("binary_session");
  expect(descriptionRead).toHaveBeenCalled();

  await f.discover({ names: ["alpha_sqlite"] });
  await expect(
    f.client.callTool({ name: "alpha_sqlite", arguments: {} }),
  ).resolves.toBeDefined();
});

it("returns ranked matches for multi-word task queries when not every word appears (#11707)", async () => {
  const f = await connect({
    bulk: false,
    extraTools: [
      { name: "a_sqlite", description: "Single keyword match" },
      { name: "z_inspector", description: "Inspect schema tables" },
    ],
  });

  const byCount = DISCOVER_TOOLS.outputSchema.parse(
    (await f.discover({ query: "sqlite schema tables", limit: 4 }))
      .structuredContent,
  );
  expect(byCount.tools[0]?.name).toBe("z_inspector");
  expect(byCount.tools.map(({ name }) => name)).toContain("a_sqlite");

  const repeated = DISCOVER_TOOLS.outputSchema.parse(
    (await f.discover({ query: "sqlite sqlite schema tables", limit: 4 }))
      .structuredContent,
  );
  expect(repeated.tools[0]?.name).toBe("z_inspector");

  const exactPrefix = DISCOVER_TOOLS.outputSchema.parse(
    (await f.discover({ query: "alpha_sqlite nonexistent", limit: 3 }))
      .structuredContent,
  );
  expect(exactPrefix.total_matches).toBeGreaterThanOrEqual(1);
  expect(exactPrefix.tools[0]?.name).toBe("alpha_sqlite");

  const unmatched = DISCOVER_TOOLS.outputSchema.parse(
    (await f.discover({ query: "alpha-no-such-tool-9995", limit: 3 }))
      .structuredContent,
  );
  expect(unmatched.total_matches).toBe(0);
  expect(unmatched.tools).toEqual([]);
});

it("truncates a discovery description on a whole Unicode character boundary", async () => {
  const prefix = "a".repeat(239);
  const f = await connect({
    extraTools: [
      {
        name: "unicode_description",
        description: `${prefix}😀 trailing description`,
      },
    ],
  });
  const page = DISCOVER_TOOLS.outputSchema.parse(
    (await f.discover({ query: "unicode_description" })).structuredContent,
  );
  const description = page.tools.find(
    (tool) => tool.name === "unicode_description",
  )?.description;
  expect(description).toBe(prefix);
  expect(description).not.toMatch(/[\uD800-\uDFFF]/u);
});

it.each(["INSPECT-ARTIFACT", "inspect_artifact"])(
  "ranks the exact name first for %s without loading a preview",
  async (query) => {
    const f = await connect({
      extraTools: [
        {
          name: "a_related",
          description: "See inspect-artifact or inspect_artifact for details.",
        },
        {
          name: "batch_inspect_artifact",
          description: "Inventory several files.",
        },
        { name: "inspect_artifact", description: "Inventory a local file." },
      ],
    });
    const preview = await f.discover({
      query,
      limit: 1,
      load: false,
    });
    const page = DISCOVER_TOOLS.outputSchema.parse(preview.structuredContent);
    expect(page.tools.map(({ name }) => name)).toEqual(["inspect_artifact"]);
    expect(page.total_matches).toBe(3);
    const next = DISCOVER_TOOLS.outputSchema.parse(
      (await f.discover({ query, offset: 1, limit: 2, load: false }))
        .structuredContent,
    );
    expect(next.tools.map((tool) => tool.name)).toEqual([
      "batch_inspect_artifact",
      "a_related",
    ]);
    expect(f.changed).not.toHaveBeenCalled();
    const exact = await f.discover({ names: ["inspect-artifact"] });
    expect(exact.isError).toBe(true);
  },
);
