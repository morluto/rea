import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { createCli, closeCliResources } from "../../../src/cli.js";
import { AnalysisCleanupLease } from "../../../src/resources/AnalysisCleanupLease.js";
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
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import {
  observeOutcome,
  phaseGate,
  settledCause,
} from "../../support/lifecycleHarness.js";
import * as guidanceAccess from "../../../src/application/GuidanceAccess.js";
import { MANAGED_SKILL_FILES } from "../../../src/application/SetupSkill.js";

const cli = createCli({});

afterAll(async () => closeCliResources());

const connectGuidance = async (mcp: TestMcp) => {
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
  return { client, resources };
};

for (const name of ["search_guidance", "read_guidance_section"] as const) {
  mcpTest(
    `cancels ${name} while an earlier guide close is retried`,
    async ({ mcp }) => {
      const { client, resources } = await connectGuidance(mcp);
      const reader = vi.fn(async () => "# Needle\nFixture guidance.\n");
      const query = { query: "needle", limit: 1 };
      let args: Record<string, unknown> = query;
      if (name === "read_guidance_section") {
        const seeded = await guidanceAccess.searchGuidanceWithReader(
          query,
          reader,
          resources,
        );
        if (
          !seeded.ok ||
          seeded.value.status !== "matches" ||
          seeded.value.matches[0] === undefined
        )
          throw new Error("Expected a fixture guidance locator");
        args = { locator: seeded.value.matches[0].locator };
        reader.mockClear();
      }
      const operation =
        name === "search_guidance"
          ? vi
              .spyOn(guidanceAccess, "searchGuidance")
              .mockImplementation((input, owner, signal) =>
                guidanceAccess.searchGuidanceWithReader(
                  input,
                  reader,
                  owner,
                  signal,
                ),
              )
          : vi
              .spyOn(guidanceAccess, "readGuidanceSection")
              .mockImplementation((input, owner, signal) =>
                guidanceAccess.readGuidanceSectionWithReader(
                  input,
                  reader,
                  owner,
                  signal,
                ),
              );

      const retry = phaseGate();
      const close = vi.fn(() => retry.hold());
      const lease = new AnalysisCleanupLease(close, [
        "fixture guide descriptor",
      ]);
      resources.retain({
        kind: "lease",
        resource: "fixture guide descriptor",
        lease,
      });
      const controller = new AbortController();
      const reason = new Error("cancel while waiting for guidance cleanup");
      const request = { name, arguments: args };
      const observed = observeToolCall(name, { kind: "none" });
      onTestFinished(async () => {
        controller.abort();
        retry.release();
        operation.mockRestore();
        observed.restore();
        await resources.close();
      });

      const pending = settledCause(
        client.callTool(request, { signal: controller.signal }),
      );
      await retry.reached(pending, "earlier guidance close retry");
      const signal = operation.mock.calls[0]?.[2];
      if (signal === undefined) throw new Error("Expected the server signal");
      const notified = new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      controller.abort(reason);
      await notified;
      expect(await pending).toMatchObject({
        code: "REQUEST_TIMEOUT",
        message: expect.stringContaining(reason.message),
      });
      const completed = operation.mock.results[0];
      if (completed?.type !== "return")
        throw new Error("Expected the guidance result");
      const outcome = await Promise.race([
        completed.value,
        nextTurn("still waiting for guidance cleanup" as const),
      ]);
      if (typeof outcome === "string") throw new Error(outcome);
      if (outcome.ok) throw new Error("Expected guidance cancellation");
      expect(outcome.error).toMatchObject({
        _tag: "AnalysisCancelledError",
        operation: name,
      });
      expect(outcome.error.cause).toBe(signal.reason);
      await observed.settled(new Promise<never>(() => undefined), name);
      expect(observed.replies).toEqual([]);
      expect(reader).not.toHaveBeenCalled();
      expect(lease.released).toBe(false);
      expect(resources.cleanupResources).toEqual(["fixture guide descriptor"]);
      expect(close).toHaveBeenCalledTimes(1);
      observed.restore();
      retry.release();
      const recovered = await client.callTool(request);
      expect(recovered.isError).not.toBe(true);
      expect(recovered.structuredContent).toMatchObject({
        status: name === "search_guidance" ? "matches" : "section",
      });
      expect(reader).toHaveBeenCalled();
      expect(lease.released).toBe(true);
      expect(close).toHaveBeenCalledTimes(1);
      expect(resources.hasPending).toBe(false);
    },
  );
}

mcpTest(
  "stops a cold guidance search when the MCP client cancels",
  async ({ mcp }) => {
    const { client, resources } = await connectGuidance(mcp);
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

mcpTest(
  "stops ranking guide sections when the MCP client cancels",
  async ({ mcp }) => {
    const { client, resources } = await connectGuidance(mcp);
    const count = 520;
    const query = "rankneedle";
    const marker = "rankfixturemarker";
    const guide = Array.from(
      { length: count },
      (_, index) =>
        `## Rank section ${String(index).padStart(3, "0")}\n\n${query} ${marker}\n`,
    ).join("\n");
    const search = vi
      .spyOn(guidanceAccess, "searchGuidance")
      .mockImplementation((input, owner, signal) =>
        guidanceAccess.searchGuidanceWithReader(
          input,
          async (path) => (path === MANAGED_SKILL_FILES[0] ? guide : "# Empty"),
          owner,
          signal,
        ),
      );
    onTestFinished(async () => {
      search.mockRestore();
      await resources.close();
    });

    const controller = new AbortController();
    const descriptor = Object.getOwnPropertyDescriptor(Set.prototype, "has")!;
    const has = Set.prototype.has;
    let visited = 0;
    Object.defineProperty(Set.prototype, "has", {
      ...descriptor,
      value(this: Set<unknown>, value: unknown) {
        if (value === query && has.call(this, marker)) {
          visited++;
          if (visited === 1) setImmediate(() => controller.abort());
        }
        return has.call(this, value);
      },
    });
    const request = { name: "search_guidance", arguments: { query, limit: 1 } };
    const observed = observeToolCall(request.name, { kind: "none" });
    const serverSettlement = new Promise<never>(() => undefined);
    try {
      const outcome = await observeOutcome(
        client.callTool(request, { signal: controller.signal }),
      );
      await observed.settled(serverSettlement, "cancelled guidance ranking");
      expect(visited).toBeGreaterThan(0);
      expect(visited).toBeLessThan(count);
      expect(outcome.ok).toBe(false);
      await observed.cancelled(
        serverSettlement,
        "SDK guidance ranking cancellation",
      );
      expect(observed.replies).toEqual([]);
      const completed = search.mock.results[0];
      if (completed?.type !== "return")
        throw new Error("Expected a search result");
      await expect(completed.value).resolves.toMatchObject({
        ok: false,
        error: { _tag: "AnalysisCancelledError", operation: "search_guidance" },
      });
      expect(resources.hasPending).toBe(false);
    } finally {
      Object.defineProperty(Set.prototype, "has", descriptor);
      controller.abort();
      observed.restore();
    }

    await expect(client.ping()).resolves.toEqual({});
    const retry = await client.callTool(request);
    const first = searchGuidanceOutputSchema.parse(retry.structuredContent);
    expect(first).toMatchObject({
      status: "matches",
      total_matches: count,
      offset: 0,
      matches: [{ heading: "Rank section 000" }],
    });
    if (first.status !== "matches" || first.next_cursor === undefined)
      throw new Error("Expected a guidance continuation");
    const next = await client.callTool({
      ...request,
      arguments: { ...request.arguments, cursor: first.next_cursor },
    });
    expect(
      searchGuidanceOutputSchema.parse(next.structuredContent),
    ).toMatchObject({
      status: "matches",
      total_matches: count,
      offset: 1,
      matches: [{ heading: "Rank section 001" }],
    });
  },
);

const run = (arguments_: readonly string[]) =>
  serveInProcessCli(cli, [...arguments_, "--json"]);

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
