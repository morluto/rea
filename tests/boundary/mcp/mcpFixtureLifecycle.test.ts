import { McpServer } from "@modelcontextprotocol/server";
import { expect, it, vi } from "vitest";

import { createTestMcp } from "../../support/mcp/mcpFixture.js";

const fixtureServer = (name: string) => new McpServer({ name, version: "1" });

it("closes every connection and reports each cleanup failure", async () => {
  const mcp = createTestMcp();
  const failures = ["first", "second"].map((name) => new Error(name));
  const servers = failures.map((failure) => {
    const server = fixtureServer(failure.message);
    const close = server.close.bind(server);
    return {
      server,
      close: vi.spyOn(server, "close").mockImplementation(async () => {
        await close();
        throw failure;
      }),
    };
  });
  const clients = [];
  for (const { server } of servers) clients.push(await mcp.connect(server));
  for (const client of clients)
    await expect(client.ping()).resolves.toEqual({});

  await expect(mcp.close()).rejects.toMatchObject({
    errors: failures.toReversed(),
  });
  for (const { close } of servers) expect(close).toHaveBeenCalledOnce();
  for (const client of clients)
    await expect(client.ping()).rejects.toThrow(/not connected/iu);
  await expect(mcp.close()).resolves.toBeUndefined();
});

it("keeps a failed handshake's own error and still closes its server", async () => {
  const mcp = createTestMcp();
  const server = fixtureServer("failed-handshake");
  const failure = new Error("controlled handshake failure");
  vi.spyOn(server, "connect").mockRejectedValueOnce(failure);
  const close = vi.spyOn(server, "close");
  await expect(mcp.connect(server)).rejects.toBe(failure);
  await mcp.close();
  expect(close).toHaveBeenCalledOnce();
});
