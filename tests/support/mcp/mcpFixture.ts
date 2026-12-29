import {
  Client,
  InMemoryTransport,
  type ClientOptions,
} from "@modelcontextprotocol/client";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { expect, onTestFinished, test as base } from "vitest";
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

export const fixtureClient = async (
  server: McpServer,
  ...owners: readonly { close(): Promise<unknown> }[]
): Promise<Client> => {
  const client = await linkFixtureClient(server, {
    name: "rea-fixture",
    version: "1",
  });
  onTestFinished(async () => {
    for (const owner of [client, server, ...owners]) await owner.close();
  });
  return client;
};

export const connectFixtureClient = async (
  server: McpServer,
  identity: McpClientIdentity,
  resources: Array<{ close(): Promise<unknown> }>,
): Promise<Client> => {
  const client = new Client(identity, {
    jsonSchemaValidator: createMcpSchemaValidation(),
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(client, server);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
};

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

interface McpConnectionOwner {
  readonly client: Client;
  readonly server: McpServer;
  readonly handshake: AbortController;
  readonly validation: ReturnType<typeof createMcpSchemaValidation> | undefined;
  clientClosed: boolean;
  serverClosed: boolean;
}

const closeConnection = async (
  connection: McpConnectionOwner,
): Promise<unknown[]> => {
  const results = await Promise.allSettled([
    (async () => {
      if (connection.clientClosed) return;
      await connection.client.close();
      connection.clientClosed = true;
    })(),
    (async () => {
      if (connection.serverClosed) return;
      await connection.server.close();
      connection.serverClosed = true;
    })(),
  ]);
  return results.flatMap((result) =>
    result.status === "rejected" ? [result.reason as unknown] : [],
  );
};

const registryClosed = (): Error => new Error("Test MCP registry is closed");

export const createTestMcp = (): TestMcp => {
  const connections = new Set<McpConnectionOwner>();
  const pending = new Set<Promise<Client>>();
  let closed = false;
  let closing: Promise<void> | undefined;
  const release = async (
    connection: McpConnectionOwner,
  ): Promise<unknown[]> => {
    const failures = await closeConnection(connection);
    if (connection.clientClosed && connection.serverClosed) {
      connection.validation?.clear();
      connections.delete(connection);
    }
    return failures;
  };

  return {
    connect: (
      server,
      identity = DEFAULT_CLIENT_IDENTITY,
      jsonSchemaValidator,
      delivery = "completeEvidenceByDefault",
    ) => {
      if (closed) return Promise.reject(registryClosed());
      let validation: ReturnType<typeof createMcpSchemaValidation> | undefined;
      if (jsonSchemaValidator === undefined) {
        validation = createMcpSchemaValidation();
        jsonSchemaValidator = validation;
      }
      const client = applyCompleteEvidenceByDefault(
        new Client(identity, { jsonSchemaValidator }),
        delivery,
      );
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const connection: McpConnectionOwner = {
        client,
        server,
        handshake: new AbortController(),
        validation,
        clientClosed: false,
        serverClosed: false,
      };
      connections.add(connection);
      const opening = Promise.resolve().then(async () => {
        try {
          if (closed) throw connection.handshake.signal.reason;
          await server.connect(serverTransport);
          if (closed) throw connection.handshake.signal.reason;
          await client.connect(clientTransport, {
            signal: connection.handshake.signal,
          });
          if (closed) throw connection.handshake.signal.reason;
          return client;
        } catch (cause) {
          if (!closed) {
            const failures = await release(connection);
            if (failures.length > 0)
              throw new AggregateError(
                [cause, ...failures],
                "MCP startup and cleanup failed",
                { cause },
              );
          }
          throw cause;
        }
      });
      pending.add(opening);
      void opening.then(
        () => pending.delete(opening),
        () => pending.delete(opening),
      );
      return opening;
    },
    close: () => {
      closed = true;
      if (closing !== undefined) return closing;
      for (const connection of connections)
        connection.handshake.abort(registryClosed());
      const attempt = (async () => {
        await Promise.allSettled(pending);
        const failures = (
          await Promise.all([...connections].reverse().map(release))
        ).flat();
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(failures, "Test MCP cleanup failed");
      })();
      closing = attempt;
      void attempt.catch(() => {
        if (closing === attempt) closing = undefined;
      });
      return attempt;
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
