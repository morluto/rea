import {
  Client,
  InMemoryTransport,
  type ClientOptions,
} from "@modelcontextprotocol/client";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { expect, test as base } from "vitest";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import {
  applyCompleteEvidenceByDefault,
  type TestDelivery,
} from "../completeEvidenceByDefault.js";

export interface McpClientIdentity {
  readonly name: string;
  readonly version: string;
}

export const createSchemaClient = (name: string) =>
  new Client(
    { name, version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );

export const linkFixtureClient = async (
  server: McpServer,
  identity: McpClientIdentity,
): Promise<Client> => {
  const client = new Client(identity, {
    jsonSchemaValidator: createMcpSchemaValidation(),
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  } catch (cause: unknown) {
    const closed = await Promise.allSettled([client.close(), server.close()]);
    const failures = closed.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (failures.length === 0) throw cause;
    throw new AggregateError(
      [cause, ...failures],
      "In-memory MCP connection and its cleanup failed",
      { cause },
    );
  }
  return client;
};

const connectOwned = async (
  client: Client,
  server: McpServer,
  resources: Array<{ close(): Promise<unknown> }>,
): Promise<Client> => {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(client, server);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
};

export const connectFixtureClient = (
  server: McpServer,
  identity: McpClientIdentity,
  resources: Array<{ close(): Promise<unknown> }>,
): Promise<Client> =>
  connectOwned(
    new Client(identity, { jsonSchemaValidator: createMcpSchemaValidation() }),
    server,
    resources,
  );

export interface TestMcp {
  connect(
    server: McpServer,
    identity?: McpClientIdentity,
    jsonSchemaValidator?: NonNullable<ClientOptions["jsonSchemaValidator"]>,
    delivery?: TestDelivery,
  ): Promise<Client>;
  close(): Promise<void>;
}

const DEFAULT_CLIENT_IDENTITY: McpClientIdentity = {
  name: "rea-vitest",
  version: "1.0.0",
};

export const createTestMcp = (): TestMcp => {
  const owned: Array<{ close(): Promise<unknown> }> = [];
  return {
    connect: async (
      server,
      identity = DEFAULT_CLIENT_IDENTITY,
      jsonSchemaValidator = createMcpSchemaValidation(),
      delivery = "completeEvidenceByDefault",
    ) => {
      const client = applyCompleteEvidenceByDefault(
        new Client(identity, { jsonSchemaValidator }),
        delivery,
      );
      return connectOwned(client, server, owned);
    },
    close: async () => {
      const closed = await Promise.allSettled(
        owned
          .splice(0)
          .reverse()
          .map((owner) => owner.close()),
      );
      const failures = closed.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1)
        throw new AggregateError(failures, "Test MCP cleanup failed");
    },
  };
};

export const mcpTest = base.extend<{ mcp: TestMcp }>({
  // oxlint-disable-next-line no-empty-pattern -- Vitest parses fixture dependencies from object destructuring.
  mcp: async ({}, use) => {
    const mcp = createTestMcp();
    try {
      await use(mcp);
    } finally {
      await mcp.close();
    }
  },
});

export const successfulTool = async (
  client: Client,
  name: string,
  arguments_: Record<string, unknown> = {},
  failureDetails: "content" | "reply" = "content",
): Promise<CallToolResult> => {
  const reply = await client.callTool({ name, arguments: arguments_ });
  const message =
    failureDetails === "reply"
      ? JSON.stringify(reply)
      : `${name}: ${JSON.stringify(reply.content)}`;
  expect(reply.isError, message).not.toBe(true);
  return reply;
};

export const callStructured = async (
  client: Client,
  name: string,
  args: Record<string, unknown>,
) => (await successfulTool(client, name, args, "reply")).structuredContent;
