import { onTestFinished } from "vitest";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { linkFixtureClient } from "./mcpFixture.js";

export const providerlessMcp = async (
  options?: Parameters<typeof createServer>[1],
) => {
  const session = createTestBinarySession(() => {
    throw new Error("This operation must not start a binary provider");
  });
  const server = createServer({ kind: "session", session }, options);
  const client = await linkFixtureClient(server, {
    name: "providerless-session",
    version: "1",
  });
  onTestFinished(async () => {
    await client.close();
    await server.close();
    await session.close();
  });
  return { client, server, session };
};
