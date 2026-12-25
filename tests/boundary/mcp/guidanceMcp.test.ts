import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { join, resolve } from "node:path";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { createCli, closeCliResources } from "../../../src/cli.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import {
  readGuidanceSectionOutputSchema,
  searchGuidanceOutputSchema,
} from "../../../src/contracts/guidanceContracts.js";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import { registerServiceTools } from "../../../src/server/serviceToolBindings.js";
import { silentLogger } from "../../../src/logger.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import * as guidanceAccess from "../../../src/application/GuidanceAccess.js";
import { MANAGED_SKILL_FILES } from "../../../src/application/SetupSkill.js";

afterAll(async () => closeCliResources());

mcpTest(
  "stops a cold guidance search when the MCP client cancels",
  async ({ mcp }) => {
    const server = new EvidenceMcpServer(
      { name: "guidance-cancellation", version: "1" },
      { capabilities: { tools: { listChanged: true } } },
      undefined,
      new ToolResultDelivery(1024 * 1024),
    );
    const resources = new ArtifactResourceScope();
    registerServiceTools(
      server,
      { guidance: resources },
      {
        logger: silentLogger,
        withAdmittedAnalysis: () =>
          Promise.reject(new Error("guidance entered analysis admission")),
      },
    );
    const client = await mcp.connect(server);
    const gate = phaseGate();
    const controller = new AbortController();
    const reason = new Error("cancel cold guidance search");
    const paths: string[] = [];
    const search = vi
      .spyOn(guidanceAccess, "searchGuidance")
      .mockImplementationOnce((input, owner, signal) =>
        guidanceAccess.searchGuidanceWithReader(
          input,
          async (path) => {
            paths.push(path);
            if (path === MANAGED_SKILL_FILES[1]) await gate.hold();
            return "# needle";
          },
          owner,
          signal,
        ),
      );
    onTestFinished(async () => {
      search.mockRestore();
      gate.release();
      await resources.close();
    });

    const request = { name: "search_guidance", arguments: { query: "needle" } };
    const pending = client.callTool(request, { signal: controller.signal });
    await gate.reached(pending, "second guide read in MCP search");
    controller.abort(reason);
    await expect(pending).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    const received = search.mock.calls[0]?.[2];
    expect(received).toBeDefined();
    if (received !== undefined && !received.aborted)
      await new Promise<void>((resolve) => {
        received.addEventListener("abort", () => resolve(), { once: true });
      });
    gate.release();
    const completed = search.mock.results[0];
    if (completed?.type !== "return")
      throw new Error("Expected the search result");
    await expect(completed.value).resolves.toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError", operation: "search_guidance" },
    });
    expect(paths).toEqual(MANAGED_SKILL_FILES.slice(0, 2));
    expect(resources.hasPending).toBe(false);
    await expect(client.ping()).resolves.toEqual({});
  },
);

const run = async (arguments_: string[]) => {
  const cli = createCli({});
  let stdout = "";
  let exitCode = 0;
  const previousExitCode = process.exitCode;
  process.exitCode = 0;
  try {
    await cli.serve([...arguments_, "--json"], {
      env: {},
      exit: (code) => {
        exitCode = code;
      },
      stdout: (chunk) => {
        stdout += chunk;
      },
    });
    return { exitCode: process.exitCode || exitCode, stdout };
  } finally {
    process.exitCode = previousExitCode ?? 0;
  }
};

it("searches and reads packaged guidance through the provider-free CLI", async () => {
  const found = await run(["guidance", "--query", "exact JavaScript module"]);
  expect(found.exitCode, found.stdout).toBe(0);
  const search = JSON.parse(found.stdout) as {
    readonly status: string;
    readonly matches: readonly {
      readonly heading: string;
      readonly locator: string;
    }[];
  };
  expect(search.status).toBe("matches");
  const selected = search.matches.find(
    ({ heading }) => heading === "Read a module without repeating analysis",
  );
  expect(selected).toBeDefined();
  const read = await run([
    "guidance",
    "--action",
    "read",
    "--locator",
    selected?.locator ?? "",
  ]);
  expect(read.exitCode, read.stdout).toBe(0);
  expect(JSON.parse(read.stdout)).toMatchObject({
    status: "section",
    heading: selected?.heading,
    locator: selected?.locator,
    source: "installed_rea_guidance",
  });
  const ignoredLimit = await run([
    "guidance",
    "--action",
    "read",
    "--locator",
    selected?.locator ?? "",
    "--limit",
    "2",
  ]);
  expect(ignoredLimit.exitCode).not.toBe(0);
});

it("reports no matches and rejects invalid CLI inputs", async () => {
  const absent = await run(["guidance", "--query", "qzxv"]);
  expect(absent.exitCode).toBe(0);
  expect(JSON.parse(absent.stdout)).toMatchObject({
    status: "no_matches",
    total_matches: 0,
  });
  const empty = await run(["guidance", "--query", "   "]);
  expect(empty.exitCode).not.toBe(0);
  const hexLimit = await run(["guidance", "--query", "module", "--limit=0x2"]);
  expect(hexLimit.exitCode).not.toBe(0);
  expect(JSON.parse(hexLimit.stdout)).toMatchObject({
    code: "VALIDATION_ERROR",
    fieldErrors: [expect.objectContaining({ path: "limit" })],
  });
  const malformed = await run([
    "guidance",
    "--action",
    "read",
    "--locator",
    "../guide.md",
  ]);
  expect(malformed.exitCode).not.toBe(0);
  expect(malformed.stdout).toContain("locator");
  const incompatible = await run([
    "guidance",
    "--action",
    "read",
    "--locator",
    "looks-like-a-locator",
    "--query",
    "module",
  ]);
  expect(incompatible.exitCode).not.toBe(0);
});

it("continues a CLI search with a query- and bundle-bound cursor", async () => {
  const first = await run(["guidance", "--query", "module", "--limit", "1"]);
  expect(first.exitCode, first.stdout).toBe(0);
  const firstPage = JSON.parse(first.stdout) as {
    readonly next_cursor?: string;
    readonly matches: readonly { readonly locator: string }[];
  };
  expect(firstPage.next_cursor).toBeDefined();
  const next = await run([
    "guidance",
    "--query",
    "module",
    "--limit",
    "1",
    "--cursor",
    firstPage.next_cursor ?? "",
  ]);
  expect(next.exitCode, next.stdout).toBe(0);
  const nextPage = JSON.parse(next.stdout) as {
    readonly matches: readonly { readonly locator: string }[];
  };
  expect(firstPage.matches[0]?.locator).toEqual(expect.any(String));
  expect(nextPage.matches[0]?.locator).toEqual(expect.any(String));
  expect(nextPage.matches[0]?.locator).not.toBe(firstPage.matches[0]?.locator);
  const wrongQuery = await run([
    "guidance",
    "--query",
    "different",
    "--cursor",
    firstPage.next_cursor ?? "",
  ]);
  expect(wrongQuery.exitCode).not.toBe(0);
});

const guidanceOutput = <T>(
  schema: { parse(value: unknown): T },
  value: unknown,
): T => {
  if (typeof value === "object" && value !== null && "result" in value)
    return schema.parse(value.result);
  return schema.parse(value);
};
mcpTest(
  "advertises provider-free guidance tools and matches the bundled search, section and cursor results over the in-memory MCP transport",
  async ({ mcp }) => {
    const server = new EvidenceMcpServer(
      { name: "guidance-test", version: "1" },
      { capabilities: { tools: { listChanged: true } } },
      undefined,
      new ToolResultDelivery(1024 * 1024),
    );
    const resources = new ArtifactResourceScope();
    onTestFinished(() => resources.close());
    const admitted: string[] = [];
    registerServiceTools(
      server,
      { guidance: resources },
      {
        logger: silentLogger,
        withAdmittedAnalysis: (operationName) => {
          admitted.push(operationName);
          return Promise.reject(
            new Error("guidance entered analysis admission"),
          );
        },
      },
    );
    const client = await mcp.connect(server);

    const listed = await client.listTools();
    expect(listed.tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["search_guidance", "read_guidance_section"]),
    );
    const invalidLocator = await client.callTool({
      name: "read_guidance_section",
      arguments: { locator: "../../outside.md" },
    });
    expect(parseMcpToolError(invalidLocator).error).toMatchObject({
      code: "invalid_request",
      details: { issues: [{ path: ["locator"], reason: "invalid_value" }] },
    });
    const invalidSearch = await client.callTool({
      name: "search_guidance",
      arguments: { query: "module", limit: 21, unexpected: true },
    });
    expect(parseMcpToolError(invalidSearch).error).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          { path: ["limit"], reason: "out_of_range", maximum: 20 },
          { path: ["unexpected"], reason: "unknown_argument" },
        ],
      },
    });
    const response = await client.callTool({
      name: "search_guidance",
      arguments: { query: "exact JavaScript module" },
    });
    expect(response.isError).not.toBe(true);
    const parsed = guidanceOutput(
      searchGuidanceOutputSchema,
      response.structuredContent,
    );
    if (parsed.status !== "matches")
      throw new Error("Expected guidance matches");
    expect(parsed).toMatchObject({
      source: "installed_rea_guidance",
      package: expect.stringMatching(/^rea-agents@/u),
    });
    const [selected] = parsed.matches;
    expect(selected).toMatchObject({
      guide: "references/javascript-applications.md",
      heading: "Read a module without repeating analysis",
      matched_terms: ["exact", "javascript", "module"],
      context: expect.stringContaining("javascript-module"),
    });
    if (selected === undefined)
      throw new Error("Expected the selected section");
    const section = await client.callTool({
      name: "read_guidance_section",
      arguments: { locator: selected.locator },
    });
    expect(section.isError).not.toBe(true);
    expect(
      guidanceOutput(
        readGuidanceSectionOutputSchema,
        section.structuredContent,
      ),
    ).toMatchObject({
      status: "section",
      guide: selected.guide,
      heading: selected.heading,
      locator: selected.locator,
      source: "installed_rea_guidance",
      content: expect.stringContaining("node_id"),
    });
    const firstPage = await client.callTool({
      name: "search_guidance",
      arguments: { query: "module", limit: 1 },
    });
    const firstResult = guidanceOutput(
      searchGuidanceOutputSchema,
      firstPage.structuredContent,
    );
    if (
      firstResult.status !== "matches" ||
      firstResult.next_cursor === undefined
    )
      throw new Error("Expected a guidance continuation token");
    const nextPage = await client.callTool({
      name: "search_guidance",
      arguments: {
        query: "module",
        limit: 1,
        cursor: firstResult.next_cursor,
      },
    });
    expect(
      guidanceOutput(searchGuidanceOutputSchema, nextPage.structuredContent),
    ).toMatchObject({ status: "matches", offset: 1 });
    expect(admitted).toEqual([]);
  },
);

it("matches guidance search, section and continuation results across CLI and the packaged stdio MCP entry point", async () => {
  const root = await createTestTempDirectory("rea-guidance-parity-stdio-");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve("scripts/rea.mjs"), "mcp"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: root,
      USERPROFILE: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_DATA_HOME: join(root, "data"),
      HOPPER_LAUNCHER_PATH: "/rea-unconfigured-deep-provider/hopper",
      NODE_OPTIONS: "--max-old-space-size=3072",
      REA_LOG_LEVEL: "silent",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => undefined);
  const client = new Client(
    { name: "guidance-parity-stdio", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  onTestFinished(async () => {
    try {
      await client.close();
    } finally {
      await transport.close();
    }
  });
  await client.connect(transport);

  const query = "exact JavaScript module";
  const cliSearch = await run(["guidance", "--query", query]);
  expect(cliSearch.exitCode, cliSearch.stdout).toBe(0);
  const cliSearchParsed = searchGuidanceOutputSchema.parse(
    JSON.parse(cliSearch.stdout),
  );
  const mcpSearch = await client.callTool({
    name: "search_guidance",
    arguments: { query },
  });
  expect(mcpSearch.isError, JSON.stringify(mcpSearch.content)).not.toBe(true);
  expect(
    guidanceOutput(searchGuidanceOutputSchema, mcpSearch.structuredContent),
  ).toEqual(cliSearchParsed);
  if (cliSearchParsed.status !== "matches")
    throw new Error("Expected guidance matches");
  const selected = cliSearchParsed.matches.find(
    ({ heading }) => heading === "Read a module without repeating analysis",
  );
  if (selected === undefined) throw new Error("Expected the selected section");

  const cliRead = await run([
    "guidance",
    "--action",
    "read",
    "--locator",
    selected.locator,
  ]);
  expect(cliRead.exitCode, cliRead.stdout).toBe(0);
  const cliReadParsed = readGuidanceSectionOutputSchema.parse(
    JSON.parse(cliRead.stdout),
  );
  const mcpRead = await client.callTool({
    name: "read_guidance_section",
    arguments: { locator: selected.locator },
  });
  expect(mcpRead.isError).not.toBe(true);
  expect(
    guidanceOutput(readGuidanceSectionOutputSchema, mcpRead.structuredContent),
  ).toEqual(cliReadParsed);

  const cliFirstPage = await run([
    "guidance",
    "--query",
    "module",
    "--limit",
    "1",
  ]);
  expect(cliFirstPage.exitCode, cliFirstPage.stdout).toBe(0);
  const cliFirst = searchGuidanceOutputSchema.parse(
    JSON.parse(cliFirstPage.stdout),
  );
  const mcpFirstPage = await client.callTool({
    name: "search_guidance",
    arguments: { query: "module", limit: 1 },
  });
  expect(mcpFirstPage.isError).not.toBe(true);
  expect(
    guidanceOutput(searchGuidanceOutputSchema, mcpFirstPage.structuredContent),
  ).toEqual(cliFirst);
  if (cliFirst.status !== "matches" || cliFirst.next_cursor === undefined)
    throw new Error("Expected a guidance continuation token");
  const cliNext = await run([
    "guidance",
    "--query",
    "module",
    "--limit",
    "1",
    "--cursor",
    cliFirst.next_cursor,
  ]);
  expect(cliNext.exitCode, cliNext.stdout).toBe(0);
  const cliNextParsed = searchGuidanceOutputSchema.parse(
    JSON.parse(cliNext.stdout),
  );
  const mcpNext = await client.callTool({
    name: "search_guidance",
    arguments: {
      query: "module",
      limit: 1,
      cursor: cliFirst.next_cursor,
    },
  });
  expect(mcpNext.isError).not.toBe(true);
  expect(
    guidanceOutput(searchGuidanceOutputSchema, mcpNext.structuredContent),
  ).toEqual(cliNextParsed);
});
