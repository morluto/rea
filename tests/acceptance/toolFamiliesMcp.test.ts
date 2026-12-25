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
  createEvidenceBundle,
  serializeEvidenceBundle,
} from "../../src/domain/evidenceBundle.js";
import {
  defaultMcpEnvironment,
  listServedTools,
} from "../fixtures/servedToolCatalog.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { analysisViewNativeEvidence } from "../fixtures/analysisView.js";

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
  {
    outputProfile: "off",
    scope: "session",
    runtimeTools: [],
    managedPack: "dotnet",
  },
  {
    outputProfile: "compact",
    scope: "session,javascript-runtime",
    managedPack: "all",
    runtimeTools:
      TOOL_CONTRACT_GROUPS.JAVASCRIPT_RUNTIME_OBSERVATION_TOOL_CONTRACTS,
  },
] as const)(
  "keeps stdio discovery, status and calls in the same $scope scope with $outputProfile schemas",
  async ({ outputProfile, scope, runtimeTools, managedPack }) => {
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
      `--tool-pack ${managedPack}`,
    );
  },
);

it.each(["browser", "browser,session"])(
  "limits oversized input recovery to the tools available in %s",
  async (families) => {
    const { client, call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: families,
      REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
      REA_MCP_MAX_INPUT_ELEMENTS: "64",
    });
    const name = "compare_web_captures";
    const load = async (tool: string) =>
      expect(
        (await call("discover_tools", { names: [tool] })).isError,
      ).not.toBe(true);
    await load(name);
    const recover = async () => {
      const { error } = parseMcpToolError(
        await call(name, { before: { inspection: Array(64).fill(0) } }),
      );
      expect(error).toMatchObject({
        code: "resource_constraint",
        details: { reported_limits: { max_input_elements: 64 } },
      });
      expect(error.remediation.action).toContain("retained-evidence");
      return error.remediation.action;
    };
    const initial = await client.listTools();
    const action = await recover();
    expect(await client.listTools()).toEqual(initial);
    if (families === "browser") {
      expect(action).not.toContain("import");
      return;
    }
    expect(action).toMatch(/discover_tools.*import_evidence_bundle/u);
    await load("import_evidence_bundle");
    const loaded = await recover();
    expect(loaded).toContain("import_evidence_bundle");
    expect(loaded).not.toContain("discover_tools");
  },
);

const retainedCapture = {
  inspection: {
    kind: "retained-evidence",
    evidence_id: `ev_${"a".repeat(64)}`,
  },
};
const captureComparison = { before: retainedCapture, after: retainedCapture };

it("recommends restarting when the input allowance cannot fit a comparison with retained references", async () => {
  const { client, call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: "browser,session",
    REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
    REA_MCP_MAX_INPUT_ELEMENTS: "1",
  });
  const comparison = "compare_web_captures";
  const importTool = "import_evidence_bundle";
  expect(
    (await call("discover_tools", { query: comparison })).isError,
  ).not.toBe(true);
  const compare = async () => {
    const { error } = parseMcpToolError(
      await call(comparison, captureComparison),
    );
    expect(error).toMatchObject({
      code: "resource_constraint",
      details: { reported_limits: { max_input_elements: 1 } },
    });
    return error.remediation.action;
  };
  const initial = await client.listTools();
  const before = await compare();
  expect(
    parseMcpToolError(await call("discover_tools", { names: [importTool] }))
      .error,
  ).toMatchObject({
    code: "resource_constraint",
    details: { reported_limits: { max_input_elements: 1 } },
  });
  expect(await client.listTools()).toEqual(initial);

  expect(
    (await call("discover_tools", { query: importTool })).isError,
  ).not.toBe(true);
  const directory = await createTestTempDirectory("rea-mcp-minimum-input-");
  const path = join(directory, "evidence.json");
  await writeFile(path, serializeEvidenceBundle(createEvidenceBundle([])));
  expect((await call(importTool, { path })).isError).not.toBe(true);
  const after = await compare();

  for (const action of [before, after]) {
    expect(action).not.toMatch(
      /retained-evidence|import_evidence_bundle|discover_tools/u,
    );
    expect(action).toMatch(
      /restart REA with a larger REA_MCP_MAX_INPUT_ELEMENTS/iu,
    );
  }
});

it.each([2, 3])(
  "checks whether a retained-reference field fits an allowance of %i elements",
  async (maximum) => {
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "browser,session",
      REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
      REA_MCP_MAX_INPUT_ELEMENTS: String(maximum),
    });
    const comparison = "compare_web_captures";
    expect(
      (await call("discover_tools", { query: comparison })).isError,
    ).not.toBe(true);
    const { error } = parseMcpToolError(
      await call(comparison, captureComparison),
    );
    expect(error).toMatchObject({
      code: "resource_constraint",
      details: { reported_limits: { max_input_elements: maximum } },
    });
    const action = error.remediation.action;
    expect(action).toMatch(
      /restart REA with a larger REA_MCP_MAX_INPUT_ELEMENTS/iu,
    );
    if (maximum === 2) {
      expect(action).not.toMatch(
        /retained-evidence|import_evidence_bundle|discover_tools/u,
      );
      return;
    }
    expect(action).toContain("retained-evidence");
    expect(action).toContain("For source Evidence retained in this connection");
    expect(action).toContain("only if the complete retry fits the allowance");
  },
);

it.each([1, 4, 5])(
  "checks Evidence-file view recovery against an allowance of %i elements",
  async (maximum) => {
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "application",
      REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
      REA_MCP_MAX_INPUT_ELEMENTS: String(maximum),
    });
    const viewTool = "inspect_analysis_view";
    expect(
      (await call("discover_tools", { query: viewTool })).isError,
    ).not.toBe(true);
    const directory = await createTestTempDirectory("rea-mcp-minimum-view-");
    const path = join(directory, "evidence.json");
    const parent = analysisViewNativeEvidence();
    await writeFile(path, JSON.stringify(parent));
    const source = { kind: "evidence-file", path };
    if (maximum === 5) {
      const minimal = await call(viewTool, {
        source,
        view: { kind: "evidence-json" },
      });
      expect(minimal.isError, JSON.stringify(minimal.content)).not.toBe(true);
      expect(minimal.structuredContent).toMatchObject({
        normalized_result: { parent_evidence_id: parent.evidence_id },
      });
    }
    const { error } = parseMcpToolError(
      await call(viewTool, {
        source,
        view: { kind: "evidence-json", ...(maximum === 5 ? { limit: 1 } : {}) },
      }),
    );
    expect(error).toMatchObject({
      code: "resource_constraint",
      details: { reported_limits: { max_input_elements: maximum } },
    });
    const action = error.remediation.action;
    expect(action).toMatch(
      /restart REA with a larger REA_MCP_MAX_INPUT_ELEMENTS/iu,
    );
    if (maximum < 5)
      expect(action).not.toMatch(/evidence-file|retained-evidence/u);
    else expect(action).toContain("evidence-file");
  },
);

it("keeps the selected family when recommending a pack for a session tool", async () => {
  const { client, call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: "javascript-runtime",
    REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
  });
  const before = await client.listTools();
  const unrelated = parseMcpToolError(
    await call("discover_tools", {
      names: ["inspect_uefi_firmware", "inspect_firmware_regions"],
    }),
  ).error;
  expect(unrelated.remediation.action).toContain("Add uefi,firmware");
  expect(unrelated.remediation.action).not.toContain("--tool-pack");
  const name = "binary_session";
  const refused = parseMcpToolError(
    await call("discover_tools", { names: [name] }),
  ).error;
  expect(refused.remediation.action).toMatch(
    /excludes the session family.*Ask.*Add session.*--tool-pack web/u,
  );
  await expect(call(name, {})).rejects.toThrow(refused.remediation.action);
  expect(await client.listTools()).toEqual(before);
});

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
  const web = ["inspect_web_page", "inspect_electron_page"];
  const grouped = await refused(web);
  expect(grouped.remediation.action).toMatch(
    /Add browser,electron.*--tool-pack web/u,
  );
  expect((await refused([...web, managed])).remediation.action).not.toContain(
    "--tool-pack",
  );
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
