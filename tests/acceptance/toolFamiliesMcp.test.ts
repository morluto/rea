import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  TOOL_CONTRACT_GROUPS,
  toolContract,
} from "../../src/contracts/toolContracts.js";
import { MCP_TOOL_PACKS } from "../../src/contracts/mcpToolPacks.js";
import { contractsForToolFamilies } from "../../src/contracts/toolFamilies.js";
import {
  defaultMcpEnvironment,
  listServedTools,
} from "../fixtures/servedToolCatalog.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

it.each(MCP_TOOL_PACKS.filter(({ id }) => id !== "all"))(
  "keeps the $id pack within 128 KiB of default tool schemas and descriptions",
  async ({ families }) => {
    const tools = await listServedTools({
      ...defaultMcpEnvironment(),
      REA_MCP_TOOL_FAMILIES: families.join(","),
    });
    const expected = contractsForToolFamilies(new Set(families)).map(
      ({ name }) => name,
    );
    expect(tools.map(({ name }) => name).sort()).toEqual(expected.sort());
    expect(Buffer.byteLength(JSON.stringify(tools))).toBeLessThanOrEqual(
      128 * 1024,
    );
  },
);

it.each([
  { outputProfile: "off", scope: "session", runtimeTools: [] },
  {
    outputProfile: "compact",
    scope: "session,javascript-runtime",
    runtimeTools:
      TOOL_CONTRACT_GROUPS.JAVASCRIPT_RUNTIME_OBSERVATION_TOOL_CONTRACTS,
  },
] as const)(
  "keeps stdio discovery, status and calls in the same $scope scope with $outputProfile schemas",
  async ({ outputProfile, scope, runtimeTools }) => {
    const { client, call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: scope,
      ...(outputProfile === "compact"
        ? { REA_MCP_OUTPUT_SCHEMA_PROFILE: outputProfile }
        : {}),
    });
    const tools = (await client.listTools()).tools;
    const names = tools.map(({ name }) => name).sort();
    expect(names).toEqual(
      [...TOOL_CONTRACT_GROUPS.SESSION_TOOL_CONTRACTS, ...runtimeTools]
        .map(({ name }) => name)
        .sort(),
    );
    for (const tool of tools) {
      if (outputProfile === "off")
        expect(tool.outputSchema, tool.name).toBeUndefined();
      else expect(tool.outputSchema, tool.name).toBeDefined();
    }
    const reply = await call("binary_session", {});
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    const status = toolContract("binary_session").outputSchema.parse(
      reply.structuredContent,
    ).result;
    expect(status.server_identity.catalog.counts.mcp_tools).toBe(names.length);
    expect(
      status.tool_availability.groups.flatMap(({ names }) => names).sort(),
    ).toEqual(names);
    await expect(
      call("inspect_native_exports", {
        path: join(process.cwd(), "disabled-target-is-never-read.elf"),
      }),
    ).rejects.toThrow(/disabled.*native.*Ask.*--tool-pack all/u);
    await expect(call("inspect_managed_artifact", {})).rejects.toThrow(
      /disabled.*managed.*Ask.*--tool-pack dotnet/u,
    );
  },
);

it("distinguishes excluded families from unknown names without loading part of a discovery request", async () => {
  const { client, call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: "session",
    REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
  });
  const before = await client.listTools();
  const refused = async (names: string[]) =>
    parseMcpToolError(await call("discover_tools", { names })).error;
  const managed = "inspect_managed_artifact";
  const single = await refused([managed]);
  expect(single.remediation.action).toMatch(
    /excludes the managed family.*Ask.*--tool-pack dotnet/u,
  );
  expect(single.remediation.action).not.toContain("Search with query");

  const preview = parseMcpToolError(
    await call("discover_tools", { names: [managed], load: false }),
  ).error;
  expect(preview.remediation.action).toBe(single.remediation.action);
  const unknown = await refused(["missing_tool"]);
  expect(unknown.remediation.action).toBe(
    "Search with query to find exact in-scope names.",
  );
  const local = "list_unknowns";
  const mixed = await refused([
    local,
    managed,
    managed,
    "missing_tool",
    "inspect_web_page",
  ]);
  expect(mixed.details?.issues).toMatchObject([
    { path: ["names", 1], message: expect.stringContaining("managed") },
    { path: ["names", 3], message: "missing_tool" },
    { path: ["names", 4], message: expect.stringContaining("browser") },
  ]);
  expect(mixed.remediation.action).toContain("Search with query");
  expect(mixed.remediation.action).toContain("Add managed,browser");
  expect(mixed.remediation.action).not.toContain("--tool-pack");
  expect(await client.listTools()).toEqual(before);
  expect((await call("discover_tools", { names: [local] })).isError).not.toBe(
    true,
  );
  expect((await client.listTools()).tools.map(({ name }) => name)).toContain(
    local,
  );
});

it("recommends a recovery pack that keeps the advertised families for direct and discovery refusals", async () => {
  const { call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: "javascript-runtime",
    REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
  });
  const direct = await call("binary_session", {});
  expect(direct.isError).toBe(true);
  const [content] = direct.content;
  if (content?.type !== "text") throw new Error("Expected an error body");
  expect(content.text).toContain("--tool-pack web");
  expect(content.text).not.toContain("--tool-pack android");

  const discovery = parseMcpToolError(
    await call("discover_tools", { names: ["binary_session"] }),
  ).error;
  expect(discovery.remediation.action).toContain("--tool-pack web");
  expect(discovery.remediation.action).not.toContain("--tool-pack android");
});

it.each([
  {
    provider: "ghidra",
    setting: "REA_GHIDRA_PROJECT_PATH",
    value: "/projects/packed.gzf",
  },
  { provider: "ida", setting: "REA_IDA_MCP_CONFIG", value: "relative.json" },
])(
  "serves unrelated tools and refuses $provider when $setting is invalid",
  async ({ provider: providerId, setting, value }) => {
    const root = await createTestTempDirectory("rea-provider-config-");
    const path = join(root, "target.elf");
    const elf = Buffer.alloc(64);
    elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
    elf.writeUInt16LE(2, 16);
    elf.writeUInt16LE(62, 18);
    elf.writeUInt32LE(1, 20);
    elf.writeUInt16LE(64, 52);
    await writeFile(path, elf);
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "session",
      [setting]: value,
    });

    const status = toolContract("binary_session").outputSchema.parse(
      (await call("binary_session", {})).structuredContent,
    ).result;
    expect(
      status.analysis_provider_candidates.find(
        ({ provider }) => provider.id === providerId,
      )?.availability,
    ).toMatchObject({
      status: "unavailable",
      code: "open_options_invalid",
      reason: expect.stringContaining(setting),
    });

    const refused = await call("open_binary", {
      path,
      provider_id: providerId,
    });
    expect(refused.isError).toBe(true);
    const [content] = refused.content;
    if (content?.type !== "text") throw new Error("Expected an error body");
    expect(JSON.parse(content.text)).toMatchObject({
      error: {
        code: "provider_unavailable",
        retry_class: "change_first",
        remediation: {
          action: expect.stringContaining(setting),
        },
      },
    });
  },
);
