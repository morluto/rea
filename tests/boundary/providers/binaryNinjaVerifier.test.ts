import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { jsonObjectSchema } from "../../../src/domain/jsonValue.js";
import { createVerifierHttpServer } from "../../../scripts/lib/verifier-http-server.mjs";
import {
  createBinaryNinjaTarget,
  RecordingBinaryNinjaMcp,
} from "../../fixtures/binaryNinjaMcp.js";
import { runOwnedCommand } from "../../../src/process/OwnedCommand.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const requestSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.unknown().optional(),
});

const run = (config: string, target: string, report: string) =>
  runOwnedCommand(
    {
      command: process.execPath,
      arguments: [
        "scripts/verify-real-binary-ninja.mjs",
        "--target",
        target,
        "--procedure",
        "main",
        "--report",
        report,
      ],
      cwd: process.cwd(),
      runId: `rea-binary-ninja-report-${randomUUID()}`,
      env: { REA_BINARY_NINJA_MCP_CONFIG: config },
    },
    { timeoutMs: 90_000, diagnosticBytes: 16_384, acceptNonZeroExit: true },
  );

it("writes private Binary Ninja failure reports only to new files", async () => {
  const root = await createTestTempDirectory("rea-binary-ninja-report-");
  const config = join(root, "registration.json");
  const registration = JSON.stringify({ url: "http://127.0.0.1:24642/mcp" });
  await writeFile(config, registration);
  // An absent target stops the verifier before any connection is attempted.
  const target = join(root, "absent");
  const fresh = join(root, "report.json");
  expect((await run(config, target, fresh)).exitCode).toBe(1);
  expect(JSON.parse(await readFile(fresh, "utf8"))).toMatchObject({
    passed: false,
    failure: { phase: "target admission" },
  });
  const collision = await run(config, target, config);
  expect(await readFile(config, "utf8")).toBe(registration);
  expect(collision.stderr.text).toContain("EEXIST");
});

it("verifies the compiled CLI and MCP workflows against one shared GUI selection", async () => {
  const { target, bytes } = await createBinaryNinjaTarget();
  const upstream = new RecordingBinaryNinjaMcp(target, bytes);
  upstream.active = "view_2";
  const { server, close } = createVerifierHttpServer(
    async (request, response) => {
      if (request.method !== "POST") {
        request.resume();
        response.writeHead(405).end();
        return;
      }
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const { id, method, params } = requestSchema.parse(JSON.parse(body));
      if (id === undefined) {
        response.writeHead(202).end();
        return;
      }
      let result;
      if (method === "initialize")
        result = {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: upstream.serverInfo(),
        };
      else if (method === "tools/list")
        result = {
          tools: upstream.tools.map((name) => ({
            name,
            inputSchema: { type: "object" },
          })),
        };
      else {
        const tool = z
          .object({ name: z.string(), arguments: jsonObjectSchema })
          .parse(params);
        const reply = await upstream.call(tool.name, tool.arguments);
        result = {
          content:
            reply.text === null ? [] : [{ type: "text", text: reply.text }],
          structuredContent: reply.structured ?? undefined,
        };
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Expected loopback address");
    const config = target.path + ".json";
    await writeFile(
      config,
      JSON.stringify({ url: `http://127.0.0.1:${address.port}/mcp` }),
    );
    const report = target.path + ".report";
    const result = await run(config, target.path, report);
    const facts = jsonObjectSchema.parse(
      JSON.parse(await readFile(report, "utf8")),
    );
    expect(
      result.exitCode,
      JSON.stringify([
        facts.failure,
        facts.failed_cli,
        facts.failed_tool_result,
        result.stderr.text,
      ]).slice(0, 1800),
    ).toBe(0);
    expect(facts.passed).toBe(true);
    expect(upstream.active).toBe("view_2");
    expect((await readFile(target.path)).equals(bytes)).toBe(true);
  } finally {
    await close();
  }
});
