import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { silentLogger } from "../../src/logger.js";
import { createServer } from "../../src/server/createServer.js";
import { createTestBinarySession } from "./binarySession.js";
import { createMcpSchemaValidation } from "./mcpSchemaValidation.js";

export type ServedTool = Awaited<
  ReturnType<Client["listTools"]>
>["tools"][number];

/**
 * Every page of `tools/list` exactly as a session server serves it: the
 * compact input presentation, dialect projection and generated guidance an
 * MCP client receives. Schema parity tests read this listing rather than a
 * contract registered on a bare SDK server, which skips the presentation.
 */
export const listServedTools = async (
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
): Promise<readonly ServedTool[]> => {
  const session = createTestBinarySession(() => {
    throw new Error("Listing tools must not start a binary provider");
  });
  const server = createServer(
    { kind: "session", session },
    { environment, logger: silentLogger },
  );
  const client = new Client(
    { name: "served-tool-catalog", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools: ServedTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(
        cursor === undefined ? undefined : { cursor },
      );
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return tools;
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
    await session.close();
  }
};

/**
 * The process environment without host `REA_MCP_*` selections, so a served
 * listing, and a server a test calls, do not depend on the developer's shell.
 */
export const defaultMcpEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("REA_MCP_")),
  );

let cachedDefaultCatalog: Promise<readonly ServedTool[]> | undefined;

/** The catalog served with default MCP settings, listed once per test module. */
export const servedToolCatalog = (): Promise<readonly ServedTool[]> =>
  (cachedDefaultCatalog ??= listServedTools(defaultMcpEnvironment()));
