import { describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  isJSONRPCNotification,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type JSONRPCResultResponse,
  type RegisteredTool,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

import { ErrorEvidenceTransport } from "./ErrorEvidenceTransport.js";
import { EvidenceMcpServer } from "./EvidenceMcpServer.js";
import {
  DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET,
  MCP_TOOLS_LIST_PAGE_BUDGET_SETTING,
  type McpToolsListPageBudget,
} from "../config/mcpToolsListPageBudget.js";
import { createToolResultDelivery } from "./toolResult.js";
import { paginateToolsList } from "./toolListPagination.js";
import { createMcpSchemaValidation } from "../../tests/fixtures/mcpSchemaValidation.js";
import { canonicalJson } from "../domain/comparisonSemantics.js";
import * as canonicalDigest from "../domain/canonicalDigest.js";
import * as jsonValueByteLength from "../domain/jsonValueByteLength.js";
import { isRecord } from "../kernel/isRecord.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

const PAGING_TEST_PAGE_BUDGET_BYTES = 8_192;

const OVERSIZED_TEST_PAGE_BUDGET_BYTES = 1_024;

const catalogInputSchema = z.strictObject(
  Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [
      `field_${String(i).padStart(2, "0")}`,
      z.string(),
    ]),
  ),
);

const createCatalogServer = (
  count: number,
  budget: McpToolsListPageBudget = DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET,
) => {
  const server = new EvidenceMcpServer(
    { name: "tools-list-pagination-test", version: "1" },
    { capabilities: {} },
    undefined,
    createToolResultDelivery(10 * 1024 * 1024),
    undefined,
    undefined,
    undefined,
    undefined,
    budget,
  );
  const registered: RegisteredTool[] = [];
  for (let i = 0; i < count; i++) {
    registered.push(
      server.registerTool(
        `pagination_tool_${String(i).padStart(3, "0")}`,
        {
          description: `Pagination test tool ${i}.`,
          inputSchema: catalogInputSchema,
        },
        async () => ({ content: [{ type: "text", text: "ok" }] }),
      ),
    );
  }
  return { server, registered };
};

type ToolsListReply = JSONRPCResultResponse & {
  result: { tools: { name: string }[]; nextCursor?: string };
};

const catalogNames = (count: number, start = 0): string[] =>
  Array.from(
    { length: count },
    (_, index) => `pagination_tool_${String(start + index).padStart(3, "0")}`,
  );

const isToolsListReply = (
  message: JSONRPCMessage | undefined,
): message is ToolsListReply =>
  message !== undefined &&
  isJSONRPCResultResponse(message) &&
  typeof message.result === "object" &&
  message.result !== null &&
  Array.isArray((message.result as { tools?: unknown }).tools);

const connect = async (server: EvidenceMcpServer, listMaxPages?: number) => {
  const validation = createMcpSchemaValidation();
  const client = new Client(
    {
      name: "tools-list-pagination-client",
      version: "1",
    },
    {
      jsonSchemaValidator: validation,
      ...(listMaxPages === undefined ? {} : { listMaxPages }),
    },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const replies: JSONRPCMessage[] = [];
  const serving = serveStdio(() => server, { transport: serverTransport });
  try {
    await client.connect(clientTransport);
    const receive = clientTransport.onmessage;
    clientTransport.onmessage = (message) => {
      replies.push(message);
      receive?.(message);
    };
    return {
      client,
      replies,
      close: async () => {
        await client.close();
        await serving.close();
        validation.clear();
      },
    };
  } catch (cause) {
    await serving.close();
    throw cause;
  }
};

const SMALL_PAGED_CATALOG_SIZE = 12;
const createPagedCatalogServer = (count = SMALL_PAGED_CATALOG_SIZE) =>
  createCatalogServer(count, pageBudget(PAGING_TEST_PAGE_BUDGET_BYTES));

describe("tools/list pagination", () => {
  it.each([
    { label: "a single tool", following: [] },
    {
      label: "a following tool",
      following: [{ name: "small_tool", inputSchema: { type: "object" } }],
    },
  ])(
    "skips hashing a refused first page with $label",
    async ({ following }) => {
      const message = toolsListMessage([
        {
          name: "oversized_tool",
          description: "x".repeat(4096),
          inputSchema: { type: "object" },
        },
        ...following,
      ]);
      const digest = vi.spyOn(canonicalDigest, "digestCanonicalValue");
      try {
        const result = await paginateToolsList(
          message,
          undefined,
          pageBudget(512),
        );
        expect(result).toMatchObject({ error: { code: -32000 } });
        expect(
          digest.mock.calls.filter(([, context]) => context === "tools/list"),
        ).toHaveLength(0);
      } finally {
        digest.mockRestore();
      }
    },
  );

  it("recovers from an unknown cursor with a complete byte-bounded listing", async () => {
    const { server } = createPagedCatalogServer(80);
    const { client, replies, close } = await connect(server);
    try {
      await expect(
        client.listTools({ cursor: "rea-tools-list:unknown" }),
      ).rejects.toMatchObject({ code: -32602 });
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(catalogNames(80));
      const pages = replies.filter(isToolsListReply);
      expect(pages.length).toBeGreaterThan(1);
      for (const page of pages) {
        expect(
          Buffer.byteLength(JSON.stringify(page), "utf8"),
        ).toBeLessThanOrEqual(PAGING_TEST_PAGE_BUDGET_BYTES);
      }
      expect(typeof pages[0]?.result.nextCursor).toBe("string");
      expect(pages.at(-1)?.result.nextCursor).toBeUndefined();
      expect(
        pages.flatMap((page) => page.result.tools.map((tool) => tool.name)),
      ).toEqual(listed.tools.map((tool) => tool.name));
    } finally {
      await close();
    }
  });

  it("finishes at the client page cap when the remaining tools fit without a cursor", async () => {
    const reference = await connect(createCatalogServer(3).server);
    let bytes: number;
    const digest = vi.spyOn(canonicalDigest, "digestCanonicalValue");
    try {
      const listed = await reference.client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(catalogNames(3));
      const pages = reference.replies.filter(isToolsListReply);
      expect(pages).toHaveLength(1);
      const [catalog] = pages;
      expect(catalog?.result.nextCursor).toBeUndefined();
      expect(
        digest.mock.calls.filter(([, context]) => context === "tools/list"),
      ).toHaveLength(0);
      if (!catalog) throw new Error("Expected a tools/list response");
      const tail = {
        ...catalog,
        result: { ...catalog.result, tools: catalog.result.tools.slice(1) },
      };
      bytes = Buffer.byteLength(JSON.stringify(tail));
    } finally {
      digest.mockRestore();
      await reference.close();
    }
    const { client, replies, close } = await connect(
      createCatalogServer(3, pageBudget(bytes)).server,
      2,
    );
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(catalogNames(3));
      const pages = replies.filter(isToolsListReply);
      expect(pages.map((page) => page.result.tools.length)).toEqual([1, 2]);
      expect(pages[1]?.result.nextCursor).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(pages[1]))).toBe(bytes);
    } finally {
      await close();
    }
  });
});

describe("tools/list large definition cancellation", () => {
  it("stops sizing inside one tool's large advertised metadata", async () => {
    const fieldCount = 128;
    const { server } = createCatalogServer(0);
    server.registerTool(
      "large_definition",
      {
        inputSchema: z.strictObject({ query: z.string() }),
        _meta: Object.fromEntries(
          Array.from({ length: fieldCount }, (_, index) => [
            `client.example/field_${String(index)}`,
            "field documentation ".repeat(64),
          ]),
        ),
      },
      async () => ({ content: [{ type: "text", text: "ok" }] }),
    );
    const { client, replies, close } = await connect(server);
    const controller = new AbortController();
    const send = ErrorEvidenceTransport.prototype.send;
    const offered = vi.spyOn(ErrorEvidenceTransport.prototype, "send");
    let fieldsRead = 0;
    try {
      await client.listTools();
      const expected = replies.filter(isToolsListReply)[0];
      if (expected === undefined) throw new Error("Expected a tools/list page");
      expect(expected.result.tools.map((tool) => tool.name)).toEqual([
        "large_definition",
      ]);
      const expectedBytes = Buffer.byteLength(JSON.stringify(expected.result));
      expect(expectedBytes).toBeGreaterThan(64 * 1_024);
      expect(expectedBytes).toBeLessThan(
        DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET.bytes,
      );

      offered.mockClear();
      offered.mockImplementationOnce(function (
        this: ErrorEvidenceTransport,
        message,
        options,
      ) {
        if (!isToolsListReply(message))
          throw new Error("Expected the SDK to offer the catalog response");
        const tool = message.result.tools[0];
        const metadata = tool && "_meta" in tool ? tool._meta : null;
        if (!isRecord(metadata))
          throw new Error("Expected advertised tool metadata");

        const tracked = new Proxy(metadata, {
          get(target, key, receiver) {
            if (Object.hasOwn(target, key) && ++fieldsRead === 1)
              setImmediate(() => controller.abort());
            return Reflect.get(target, key, receiver);
          },
        });
        return send.call(
          this,
          {
            ...message,
            result: {
              ...message.result,
              tools: [{ ...tool, _meta: tracked }],
            },
          },
          options,
        );
      });
      const before = replies.length;
      await expect(
        client.listTools({}, { signal: controller.signal }),
      ).rejects.toBeInstanceOf(Error);
      const publication = offered.mock.results[0];
      if (publication?.type !== "return")
        throw new Error("Expected the transport to process the reply");
      await publication.value;
      expect(fieldsRead).toBeGreaterThan(0);
      expect(fieldsRead).toBeLessThan(fieldCount);
      expect(replies.slice(before).filter(isToolsListReply)).toHaveLength(0);

      await expect(client.ping()).resolves.toEqual({});
      await client.listTools();
      const [retried] = replies.slice(before).filter(isToolsListReply);
      if (retried === undefined) throw new Error("Expected a retry page");
      expect(retried.result).toEqual(expected.result);
      expect(Buffer.byteLength(JSON.stringify(retried.result))).toBe(
        expectedBytes,
      );
    } finally {
      controller.abort();
      offered.mockRestore();
      await close();
    }
  });
});

describe("tools/list page cancellation", () => {
  it.each([
    ["initial", "sizing", 128 * 1_024],
    ["resumed", "sizing", 128 * 1_024],
    ["initial", "sizing", PAGING_TEST_PAGE_BUDGET_BYTES],
    ["initial", "digest", PAGING_TEST_PAGE_BUDGET_BYTES],
    ["resumed", "digest", PAGING_TEST_PAGE_BUDGET_BYTES],
  ] as const)(
    "stops the %s page when the SDK caller cancels during %s at %i bytes",
    async (pageKind, stage, bytes) => {
      const crossesCheckpoint = bytes > PAGING_TEST_PAGE_BUDGET_BYTES;
      const budget = pageBudget(bytes);
      const { server } = createCatalogServer(
        crossesCheckpoint ? 200 : SMALL_PAGED_CATALOG_SIZE,
        budget,
      );
      const { client, replies, close } = await connect(server);
      const controller = new AbortController();
      const offered = vi.spyOn(ErrorEvidenceTransport.prototype, "send");
      const wire = vi.spyOn(InMemoryTransport.prototype, "send");
      let armed = false;
      const calculate = canonicalDigest.digestCanonicalValue;
      const digest = vi
        .spyOn(canonicalDigest, "digestCanonicalValue")
        .mockImplementation((...args) => {
          if (armed && stage === "digest" && args[1] === "tools/list")
            setImmediate(() => controller.abort());
          return calculate(...args);
        });
      const measure = jsonValueByteLength.jsonValueByteLengthSteps;
      let sized = 0;
      const sizing = vi
        .spyOn(jsonValueByteLength, "jsonValueByteLengthSteps")
        .mockImplementation((value, maximum) => {
          if (
            armed &&
            value !== null &&
            typeof value === "object" &&
            "name" in value &&
            typeof value.name === "string" &&
            value.name.startsWith("pagination_tool_")
          ) {
            sized++;
            if (stage === "sizing" && sized === 1)
              setImmediate(() => controller.abort());
          }
          return measure(value, maximum);
        });
      try {
        await client.listTools();
        const [first, second] = replies.filter(isToolsListReply);
        if (first?.result.nextCursor === undefined || second === undefined)
          throw new Error("Expected the catalog to use multiple pages");
        const expected = pageKind === "resumed" ? second : first;
        const parameters =
          pageKind === "resumed" ? { cursor: first.result.nextCursor } : {};
        const before = replies.length;
        offered.mockClear();
        wire.mockClear();
        digest.mockClear();
        armed = true;
        const outcome = await client
          .listTools(parameters, { signal: controller.signal })
          .then(
            () => "replied",
            () => "cancelled",
          );
        const reply = offered.mock.calls[0]?.[0];
        const publication = offered.mock.results[0];
        if (
          reply === undefined ||
          !isToolsListReply(reply) ||
          publication?.type !== "return"
        )
          throw new Error("Expected the SDK to offer the catalog response");
        await publication.value;
        expect(replies.slice(before).filter(isToolsListReply)).toHaveLength(0);
        expect(outcome).toBe("cancelled");
        expect(
          wire.mock.calls.some(
            ([message]) =>
              isJSONRPCNotification(message) &&
              message.method === "notifications/cancelled" &&
              message.params?.requestId === reply.id,
          ),
        ).toBe(true);
        if (stage === "digest" && pageKind === "resumed") expect(sized).toBe(0);
        else expect(sized).toBeGreaterThan(0);
        if (crossesCheckpoint)
          expect(sized).toBeLessThan(expected.result.tools.length);
        expect(
          digest.mock.calls.filter(([, context]) => context === "tools/list"),
        ).toHaveLength(pageKind === "resumed" || stage === "digest" ? 1 : 0);

        armed = false;
        await expect(client.ping()).resolves.toEqual({});
        const beforeRetry = replies.length;
        await client.listTools(parameters);
        const retried = replies.slice(beforeRetry).filter(isToolsListReply)[0]!;
        expect(retried.result).toEqual(expected.result);
        expect(
          Buffer.byteLength(JSON.stringify(retried), "utf8"),
        ).toBeLessThanOrEqual(budget.bytes);
      } finally {
        controller.abort();
        sizing.mockRestore();
        digest.mockRestore();
        wire.mockRestore();
        offered.mockRestore();
        await close();
      }
    },
  );
});

describe("tools/list refusal and recovery", () => {
  it("stops a cancelled catalog reply before paginating or writing it", async () => {
    const { server } = createPagedCatalogServer();
    const { client, replies, close } = await connect(server);
    const controller = new AbortController();
    const send = ErrorEvidenceTransport.prototype.send;
    const offered = vi.spyOn(ErrorEvidenceTransport.prototype, "send");
    const wire = vi.spyOn(InMemoryTransport.prototype, "send");
    const digest = vi.spyOn(canonicalDigest, "digestCanonicalValue");
    try {
      await client.listTools();
      const [firstPage, secondPage] = replies.filter(isToolsListReply);
      const cursor = firstPage?.result.nextCursor;
      if (cursor === undefined || secondPage === undefined)
        throw new Error("Expected two catalog pages and a resume cursor");
      offered.mockClear();
      wire.mockClear();
      digest.mockClear();
      offered.mockImplementationOnce(function (
        this: ErrorEvidenceTransport,
        message,
        options,
      ) {
        const publication = send.call(this, message, options);
        controller.abort();
        return publication;
      });

      await expect(
        client.listTools({ cursor }, { signal: controller.signal }),
      ).rejects.toBeInstanceOf(Error);
      const reply = offered.mock.calls[0]?.[0];
      const publication = offered.mock.results[0];
      if (
        reply === undefined ||
        !isToolsListReply(reply) ||
        publication?.type !== "return"
      )
        throw new Error("Expected the SDK to offer the resumed catalog reply");
      await publication.value;
      expect(
        wire.mock.calls.some(
          ([message]) =>
            isJSONRPCNotification(message) &&
            message.method === "notifications/cancelled" &&
            message.params?.requestId === reply.id,
        ),
      ).toBe(true);
      expect(
        replies.some(
          (message) =>
            isJSONRPCResultResponse(message) && message.id === reply.id,
        ),
      ).toBe(false);

      expect(
        digest.mock.calls.filter(([, context]) => context === "tools/list"),
      ).toHaveLength(0);

      const beforeRetry = replies.length;
      await client.listTools({ cursor });
      expect(
        replies.slice(beforeRetry).filter(isToolsListReply)[0]?.result,
      ).toEqual(secondPage.result);
    } finally {
      controller.abort();
      offered.mockRestore();
      wire.mockRestore();
      digest.mockRestore();
      await close();
    }
  });

  it("rejects a stale cursor after the catalog changes", async () => {
    const { server, registered } = createPagedCatalogServer();
    const { client, replies, close } = await connect(server);
    try {
      await client.listTools();
      const firstPage = replies.filter(isToolsListReply)[0];
      const cursor = firstPage?.result.nextCursor;
      expect(typeof cursor).toBe("string");
      registered[0]?.disable();
      await expect(client.listTools({ cursor })).rejects.toMatchObject({
        code: -32602,
      });
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(
        catalogNames(SMALL_PAGED_CATALOG_SIZE - 1, 1),
      );
    } finally {
      await close();
    }
  });

  it("fails a single oversized tool with the page-budget setting", async () => {
    const { server } = createCatalogServer(
      0,
      pageBudget(OVERSIZED_TEST_PAGE_BUDGET_BYTES),
    );
    server.registerTool(
      "oversized_tool",
      {
        description: "A single tool whose schema exceeds the page budget.",
        inputSchema: catalogInputSchema,
      },
      async () => ({ content: [{ type: "text", text: "ok" }] }),
    );
    const { client, close } = await connect(server);
    try {
      await expect(client.listTools()).rejects.toMatchObject({
        code: -32000,
        data: {
          code: "resource_constraint",
          details: {
            limit: {
              control_kind: "environment",
              environment: MCP_TOOLS_LIST_PAGE_BUDGET_SETTING,
              effective_value: OVERSIZED_TEST_PAGE_BUDGET_BYTES,
              unit: "bytes",
              minimum: DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET.floorBytes,
              maximum: DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET.maximumBytes,
              default_value: DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET.defaultBytes,
              applies_at: "next_startup",
            },
            reported_limits: {
              setting: MCP_TOOLS_LIST_PAGE_BUDGET_SETTING,
              source: "setting",
              effective_bytes: OVERSIZED_TEST_PAGE_BUDGET_BYTES,
              default_bytes: DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET.defaultBytes,
              maximum_bytes: DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET.maximumBytes,
              tool_name: "oversized_tool",
            },
          },
          remediation: {
            action: expect.stringContaining(MCP_TOOLS_LIST_PAGE_BUDGET_SETTING),
          },
        },
      });
    } finally {
      await close();
    }
  });
});

const listedTool = (name: string, field: string) => ({
  name,
  description: `Tool ${name}`,
  inputSchema: {
    type: "object",
    properties: { [field]: { type: "string", description: field } },
  },
});

const toolsListMessage = (tools: readonly unknown[]): JSONRPCMessage => ({
  jsonrpc: "2.0",
  id: 1,
  result: { tools },
});

const pageBudget = (bytes: number): McpToolsListPageBudget => ({
  ...DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET,
  bytes,
  source: "setting",
});

it("rejects extra text on an issued tools/list cursor", async () => {
  const { server } = createPagedCatalogServer();
  const { client, replies, close } = await connect(server);
  try {
    await client.listTools();
    const [first, second] = replies
      .filter(isToolsListReply)
      .map((page) => page.result);
    if (first?.nextCursor === undefined)
      throw new Error("Expected a paged catalog");
    for (const suffix of ["!", "=copied"])
      await expect(
        client.listTools({ cursor: first.nextCursor + suffix }),
      ).rejects.toMatchObject({ code: -32602 });
    const resumed = await client.listTools({ cursor: first.nextCursor });
    expect(resumed.tools).toEqual(second?.tools);
  } finally {
    await close();
  }
});

describe("tools/list cursor identity", () => {
  it("preserves cursor digests and byte-sized pages for escaped Unicode", async () => {
    const tools = Array.from({ length: 8 }, (_, index) => ({
      ...listedTool(`unicode_${String(index)}`, 'quoted"field\\name'),
      description: 'quotes " slash \\ newline\n fox 🦊 lone \ud800'.repeat(8),
    }));
    const message = toolsListMessage(tools);
    const budget = pageBudget(1024);
    const digest = sha256Hex(canonicalJson(tools, "tools/list"));
    const received: unknown[] = [];
    let cursor: string | undefined;
    for (let index = 0; index < tools.length; index++) {
      const page = await paginateToolsList(message, cursor, budget);
      if (!isToolsListReply(page))
        throw new Error("Expected a tools/list page");
      expect(
        Buffer.byteLength(JSON.stringify(page), "utf8"),
      ).toBeLessThanOrEqual(budget.bytes);
      received.push(...page.result.tools);
      cursor = page.result.nextCursor;
      if (cursor === undefined) break;
      expect(
        JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
      ).toMatchObject({
        digest,
      });
    }
    expect(cursor).toBeUndefined();
    expect(received).toEqual(tools);
  });

  it("invalidates a cursor when a tool schema changes and the name does not", async () => {
    const original = [
      listedTool("same", "alpha-field-with-enough-text"),
      listedTool("other", "beta-field-with-enough-text"),
    ];
    const renamedSchema = [
      listedTool("same", "gamma-field-with-different-text"),
      listedTool("other", "beta-field-with-enough-text"),
    ];
    const whole = toolsListMessage(original);
    const wholeBytes = Buffer.byteLength(JSON.stringify(whole), "utf8");
    const budget = pageBudget(wholeBytes - 1);
    const first = await paginateToolsList(whole, undefined, budget);
    expect(isToolsListReply(first)).toBe(true);
    if (!isToolsListReply(first)) return;
    const cursor = first.result.nextCursor;
    expect(typeof cursor).toBe("string");
    const resumed = await paginateToolsList(
      toolsListMessage(renamedSchema),
      cursor,
      budget,
    );
    expect(resumed).toMatchObject({
      error: {
        code: -32602,
        message: expect.stringContaining("catalog changed"),
      },
    });
    const same = await paginateToolsList(
      toolsListMessage(original),
      cursor,
      budget,
    );
    expect(isToolsListReply(same)).toBe(true);
  });

  it("rejects one tool that exceeds an explicit page budget", async () => {
    const tool = listedTool("solo", "x".repeat(200));
    const message = toolsListMessage([tool]);
    const bytes = Buffer.byteLength(JSON.stringify(message), "utf8");
    const refused = await paginateToolsList(
      message,
      undefined,
      pageBudget(bytes - 1),
    );
    expect(refused).toMatchObject({
      error: {
        code: -32000,
        data: {
          code: "resource_constraint",
          details: {
            reported_limits: {
              setting: MCP_TOOLS_LIST_PAGE_BUDGET_SETTING,
              source: "setting",
              effective_bytes: bytes - 1,
              tool_name: "solo",
            },
          },
        },
      },
    });
  });

  it("admits a prefix exactly at its real cursor budget but not one byte below", async () => {
    const tools = ["first", "second", "third", "fourth"].map((name) =>
      listedTool(name, "field".repeat(20)),
    );
    const message = toolsListMessage(tools);
    const nextCursor = Buffer.from(
      JSON.stringify({
        v: 1,
        offset: 2,
        digest: sha256Hex(canonicalJson(tools, "tools/list")),
      }),
    ).toString("base64url");
    const expected = {
      ...message,
      result: { tools: tools.slice(0, 2), nextCursor },
    };
    const exact = Buffer.byteLength(JSON.stringify(expected));
    expect(
      await paginateToolsList(message, undefined, pageBudget(exact)),
    ).toEqual(expected);
    const digest = vi.spyOn(canonicalDigest, "digestCanonicalValue");
    try {
      const smaller = await paginateToolsList(
        message,
        undefined,
        pageBudget(exact - 1),
      );
      expect(smaller).toMatchObject({ result: { tools: tools.slice(0, 1) } });
      expect(Buffer.byteLength(JSON.stringify(smaller))).toBeLessThan(exact);
      expect(
        digest.mock.calls.filter(([, context]) => context === "tools/list"),
      ).toHaveLength(1);
    } finally {
      digest.mockRestore();
    }
  });

  it("returns a fitting final page without a cursor on a resumed listing", async () => {
    const first = listedTool("a", "a".repeat(10));
    const second = listedTool("b", "b".repeat(16));
    const third = listedTool("c", "c".repeat(5));
    const whole = toolsListMessage([first, second, third]);
    const finalPage = toolsListMessage([second, third]);
    const budget = pageBudget(
      Buffer.byteLength(JSON.stringify(finalPage), "utf8"),
    );
    const firstPage = await paginateToolsList(whole, undefined, budget);
    expect(isToolsListReply(firstPage)).toBe(true);
    if (!isToolsListReply(firstPage)) return;
    expect(firstPage.result.tools.map((tool) => tool.name)).toEqual(["a"]);
    const cursor = firstPage.result.nextCursor;
    expect(typeof cursor).toBe("string");
    const resumed = await paginateToolsList(whole, cursor, budget);
    expect(isToolsListReply(resumed)).toBe(true);
    if (!isToolsListReply(resumed)) return;
    expect(resumed.result.tools.map((tool) => tool.name)).toEqual(["b", "c"]);
    expect(resumed.result.nextCursor).toBeUndefined();
  });

  it("accounts for the reply envelope when the catalog is empty", async () => {
    const message = toolsListMessage([]);
    const exact = Buffer.byteLength(JSON.stringify(message), "utf8");
    await expect(
      paginateToolsList(message, undefined, pageBudget(exact)),
    ).resolves.toEqual(message);
    await expect(
      paginateToolsList(message, undefined, pageBudget(exact - 1)),
    ).resolves.toMatchObject({
      error: { code: -32000 },
    });
  });
});
