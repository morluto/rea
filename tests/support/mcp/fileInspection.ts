import type { Client } from "@modelcontextprotocol/client";
import { expect } from "vitest";

import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { mcpTest } from "./mcpFixture.js";

export const fileInspectionTest = mcpTest.extend<{ client: Client }>({
  client: async ({ mcp }, use) => {
    const session = createTestBinarySession(() => {
      throw new Error("File inspection must not start a deep provider");
    });
    try {
      const client = await mcp.connect(
        createServer({ kind: "session", session }),
      );
      await use(client);
    } finally {
      const result = await session.close();
      if (!result.ok) throw result.error;
    }
  },
});

export const expectInspectionHints = async (
  client: Client,
  name: string,
): Promise<void> => {
  const advertised = (await client.listTools()).tools.find(
    (tool) => tool.name === name,
  );
  expect(advertised?.annotations).toMatchObject({
    readOnlyHint: false,
    idempotentHint: true,
  });
};
