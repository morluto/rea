import { expect } from "vitest";

import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";

const OPEN_TARGET =
  "Acts on the open target. Call open_binary with its local path to open one.";

const sessionServer = () =>
  createServer({
    kind: "session",
    session: createTestBinarySession(() => {
      throw new Error("argument and target checks run before the provider");
    }),
  });

mcpTest(
  "tells an agent to open a target before an active-target tool",
  async ({ mcp }) => {
    const client = await mcp.connect(sessionServer());
    const tools = (await client.listTools()).tools;
    const description = (name: string) =>
      tools.find((tool) => tool.name === name)?.description ?? "";

    expect(description("search_strings")).toContain(OPEN_TARGET);
    expect(description("inspect_go_binary")).not.toContain(OPEN_TARGET);

    const mismatched = parseMcpToolError(
      await client.callTool({
        name: "search_strings",
        arguments: { path: "C:\\x\\target.exe" },
      }),
    ).error;
    expect(mismatched.code).toBe("invalid_request");
    expect(mismatched.remediation.action).toContain("open_binary");
    expect(mismatched.remediation.action).not.toContain(
      "declared input schema",
    );
    expect(mismatched.details?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: ["pattern"] }),
        expect.objectContaining({ path: ["path"], reason: "unknown_argument" }),
      ]),
    );

    const closed = parseMcpToolError(
      await client.callTool({
        name: "search_strings",
        arguments: { pattern: "http" },
      }),
    ).error;
    expect(closed.code).toBe("target_unavailable");
    expect(closed.message).toContain("open_binary");

    for (const call of [
      { name: "binary_overview", arguments: { path: "/tmp/a.exe" } },
      {
        name: "analyze_function",
        arguments: { procedure: "main", path: "/tmp/a.exe" },
      },
    ]) {
      const error = parseMcpToolError(await client.callTool(call)).error;
      expect(error.remediation.action, call.name).toContain("open_binary");
    }

    const standalone = parseMcpToolError(
      await client.callTool({
        name: "inspect_go_binary",
        arguments: {},
      }),
    ).error;
    expect(standalone.code).toBe("invalid_request");
    expect(standalone.remediation.action).not.toContain("open_binary");
  },
);
