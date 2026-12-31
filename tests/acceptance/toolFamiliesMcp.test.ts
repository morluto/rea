import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  TOOL_CONTRACT_GROUPS,
  toolContract,
} from "../../src/contracts/toolContracts.js";
import { DISCOVER_TOOLS } from "../../src/contracts/catalog/catalogDiscovery.js";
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
import { evidenceSchema } from "../../src/domain/evidence.js";
import { agentBudgetSummaryResultOf } from "../../src/domain/agentResultBudget.js";
import { byteEntropySummaryViewResultSchema } from "../../src/domain/analysisView/summarySchemas/byteEntropySummarySchema.js";
import { managedMemberSummaryViewResultSchema } from "../../src/domain/analysisView/summarySchemas/managedSummarySchemas.js";
import { buildManagedPeFixture } from "../../src/dotnet/ManagedPe.fixture.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../fixtures/temporaryDirectory.js";
import { analysisViewNativeEvidence } from "../fixtures/analysisView.js";

const PACK_BUDGET_BYTES: Readonly<Record<string, number>> = {
  native: 160 * 1024,
};

it.each(MCP_TOOL_PACKS.filter(({ id }) => id !== "all"))(
  "keeps the $id pack within its size budget of default tool schemas and descriptions",
  async ({ families, id }) => {
    const tools = await listServedTools({
      ...defaultMcpEnvironment(),
      REA_MCP_TOOL_FAMILIES: families.join(","),
    });
    const expected = contractsForToolFamilies(new Set(families)).map(
      ({ name }) => name,
    );
    expect(tools.map(({ name }) => name).sort()).toEqual(expected.sort());
    expect(Buffer.byteLength(JSON.stringify(tools))).toBeLessThanOrEqual(
      PACK_BUDGET_BYTES[id] ?? 128 * 1024,
    );
  },
);

it.each([
  {
    outputProfile: "off",
    scope: "session",
    runtimeTools: [],
    managedOption: "--tool-pack dotnet",
    nativeOption: "--tool-pack native",
  },
  {
    outputProfile: "compact",
    scope: "session,javascript-runtime",
    managedOption: "--tool-families session,javascript-runtime,managed",
    nativeOption: "--tool-families session,javascript-runtime,native",
    runtimeTools:
      TOOL_CONTRACT_GROUPS.JAVASCRIPT_RUNTIME_OBSERVATION_TOOL_CONTRACTS,
  },
] as const)(
  "keeps stdio discovery, status and calls in the same $scope scope with $outputProfile schemas",
  async ({
    outputProfile,
    scope,
    runtimeTools,
    managedOption,
    nativeOption,
  }) => {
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
    ).rejects.toThrow(nativeOption);
    await expect(call("inspect_managed_artifact", {})).rejects.toThrow(
      managedOption,
    );
  },
);

it.each([
  { families: "native,session", reader: "get_evidence_bundle" },
  { families: "native", reader: "resources/read" },
])(
  "reads the full result via $reader when $families excludes views",
  async ({ families, reader }) => {
    const { client, call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: families,
    });
    const tools = (await client.listTools()).tools;
    const names = tools.map(({ name }) => name);
    expect(names).not.toContain("inspect_analysis_view");
    const path = await createTestTempFile(
      "rea-summary-parent-",
      "sample.bin",
      Buffer.alloc(512),
    );
    const result = await call("inspect_byte_entropy", {
      path,
      detail: "summary",
      block_size: 256,
    });
    expect(result.isError).not.toBe(true);
    const { parent_evidence_id: parent } =
      byteEntropySummaryViewResultSchema.parse(
        evidenceSchema.parse(result.structuredContent).normalized_result,
      );
    await unlink(path);
    const instructions = client.getInstructions();
    expect(instructions).toContain("include views for paging before analysis");
    const expected = {
      evidence_id: parent,
      normalized_result: {
        block_size: 256,
        blocks: [expect.any(Object), expect.any(Object)],
      },
    };
    expect(names.includes("get_evidence_bundle")).toBe(
      reader === "get_evidence_bundle",
    );
    if (reader === "get_evidence_bundle") {
      expect(instructions).toContain(
        "get_evidence_bundle using detail=records and filters.evidence_id=normalized_result.parent_evidence_id",
      );
      const record = await call("get_evidence_bundle", {
        detail: "records",
        filters: { evidence_id: parent },
      });
      expect(record.isError).not.toBe(true);
      expect(record.structuredContent).toMatchObject({
        result: { matching_records: 1, records: [expected] },
      });
    } else {
      expect(instructions).not.toContain("get_evidence_bundle");
      expect(instructions).toContain(
        "resources/read at rea://evidence/{evidence_id}",
      );
      const { contents } = await client.readResource({
        uri: `rea://evidence/${parent}`,
      });
      expect(contents).toHaveLength(1);
      const [record] = contents;
      if (record === undefined || !("text" in record))
        throw new Error("Expected text Evidence");
      expect(evidenceSchema.parse(JSON.parse(record.text))).toMatchObject(
        expected,
      );
    }
    expect(
      tools.find(({ name }) => name === "inspect_byte_entropy")?.inputSchema
        .properties?.detail,
    ).toMatchObject({
      description: expect.stringContaining("inspect_analysis_view if enabled"),
    });
  },
);

it("adds only the view reader and pages a budgeted managed summary without the application family", async () => {
  const families = "managed,session";
  const { client, call } = await connectLocalToolsMcp(
    {
      REA_MCP_TOOL_FAMILIES: families + ",views",
      REA_AGENT_RESULT_BUDGET_BYTES: "16384",
    },
    undefined,
    {},
    undefined,
    "budgeted",
  );
  const before = contractsForToolFamilies(new Set(families.split(","))).map(
    ({ name }) => name,
  );
  expect(client.getInstructions()).not.toContain(
    "include views for paging before analysis",
  );
  const listed = (await client.listTools()).tools;
  expect(listed.map(({ name }) => name).sort()).toEqual(
    [...before, "inspect_analysis_view"].sort(),
  );
  const application = await listServedTools({
    ...defaultMcpEnvironment(),
    REA_MCP_TOOL_FAMILIES: "application",
  });
  const isView = ({ name }: { name: string }) =>
    name === "inspect_analysis_view";
  expect(listed.find(isView)).toEqual(application.find(isView));
  const path = await createTestTempFile(
    "rea-focused-view-",
    "fixture.dll",
    buildManagedPeFixture({ additionalEmptyTypes: 1, methodRowCount: 8 }),
  );
  const result = await call("inspect_managed_members", { path });
  expect(result.isError).not.toBe(true);
  const { summary, delivery } = agentBudgetSummaryResultOf(
    evidenceSchema,
  ).parse(result.structuredContent);
  const { parent_evidence_id: parent } =
    managedMemberSummaryViewResultSchema.parse(summary.normalized_result);
  expect(summary.evidence_links).toEqual([parent]);
  expect(delivery).toMatchObject({
    kind: "agent-budget-summary",
    evidence_id: parent,
    retained: "session",
    next: { operation: "inspect_analysis_view" },
  });
  await unlink(path);
  for (const [offset, name] of ["Empty0", "Program"].entries()) {
    const page = await call("inspect_analysis_view", {
      source: { kind: "retained-evidence", evidence_id: parent },
      view: {
        kind: "managed-members",
        collection: "types",
        fields: ["name"],
        offset,
        limit: 1,
      },
    });
    expect(page.isError).not.toBe(true);
    expect(page.structuredContent).toMatchObject({
      evidence_links: [parent],
      normalized_result: {
        parent_evidence_id: parent,
        coverage: { total: 2, next_offset: offset === 0 ? 1 : null },
        page: { collection: "types", rows: [{ source_index: offset, name }] },
      },
    });
  }
  await expect(call("inspect_analysis_settings", {})).rejects.toThrow(
    "--tool-families managed,session,application",
  );
});

it("loads a view on its own without exposing the rest of the application family", async () => {
  const { client, call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: "views",
    REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
  });
  const view = "inspect_analysis_view";
  const discovery = (names: string[]) => call("discover_tools", { names });
  const initial = await client.listTools();
  const refused = parseMcpToolError(
    await discovery([view, "inspect_analysis_settings"]),
  ).error;
  expect(refused.remediation.action).toContain("--tool-families application");
  expect((await client.listTools()).tools).toEqual(initial.tools);
  expect((await discovery([view])).isError).not.toBe(true);
  expect(
    (await client.listTools()).tools.map(({ name }) => name).sort(),
  ).toEqual(["discover_tools", view]);
});

it("finds native tools by compiler, section and stream names without loading them", async () => {
  const { client, call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: "native,session",
    REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
  });
  const before = await client.listTools();
  for (const [query, name] of [
    ["gfortran", "identify_native_toolchain"],
    ["Flang", "identify_native_toolchain"],
    [".debug_str_offsets", "inspect_dwarf_units"],
    ["__kcrctab", "inspect_kernel_module"],
    ["DT_RUNPATH", "inspect_elf_dependencies"],
    ["Memory64List", "inspect_windows_minidump"],
  ] as const) {
    const reply = await call("discover_tools", { query, load: false });
    const page = DISCOVER_TOOLS.outputSchema.parse(reply.structuredContent);
    expect
      .soft(
        page.tools.map((tool) => tool.name),
        query,
      )
      .toContain(name);
  }
  expect(await client.listTools()).toEqual(before);
});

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
  expect(unrelated.remediation.action).toContain(
    "--tool-families javascript-runtime,uefi,firmware.",
  );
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
  expect(mixed.remediation.action).toContain(
    "--tool-families session,managed,browser.",
  );
  expect(mixed.remediation.action).not.toContain("--tool-pack");
  expect(await client.listTools()).toEqual(before);
  expect((await call("discover_tools", { names: [local] })).isError).not.toBe(
    true,
  );
  expect((await client.listTools()).tools.map(({ name }) => name)).toContain(
    local,
  );
});

it("serves unrelated tools and refuses every provider whose setting is invalid", async () => {
  const settings = {
    ghidra: ["REA_GHIDRA_PROJECT_PATH", "/projects/packed.gzf"],
    ida: ["REA_IDA_MCP_CONFIG", "relative.json"],
    "binary-ninja": ["REA_BINARY_NINJA_MCP_CONFIG", "relative.json"],
  } as const;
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
    ...Object.fromEntries(Object.values(settings)),
  });

  const status = toolContract("binary_session").outputSchema.parse(
    (await call("binary_session", {})).structuredContent,
  ).result;
  for (const [providerId, [setting]] of Object.entries(settings)) {
    expect(
      status.analysis_provider_candidates.find(
        ({ provider }) => provider.id === providerId,
      )?.availability,
      providerId,
    ).toMatchObject({
      status: "unavailable",
      code: "open_options_invalid",
      reason: expect.stringContaining(setting),
    });
    const refused = await call("open_binary", {
      path,
      provider_id: providerId,
    });
    expect(parseMcpToolError(refused).error, providerId).toMatchObject({
      code: "provider_unavailable",
      retry_class: "change_first",
      remediation: { action: expect.stringContaining(setting) },
    });
  }
});

const connectWithInputLimit = async (families: string, maximum: number) => {
  const { client, call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: families,
    REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
    REA_MCP_MAX_INPUT_ELEMENTS: String(maximum),
  });
  const discover = async (query: string) =>
    expect((await call("discover_tools", { query })).isError).not.toBe(true);
  const recovery = async (name: string, args: Record<string, unknown>) => {
    const { error } = parseMcpToolError(await call(name, args));
    expect(error).toMatchObject({
      code: "resource_constraint",
      details: { reported_limits: { max_input_elements: maximum } },
    });
    return error.remediation.action;
  };
  return { client, call, discover, recovery };
};

it.each([1, 2, 3, 4])(
  "offers an admissible next call after an MCP discovery preview with %i input elements",
  async (maximum) => {
    const { client, call, recovery } = await connectWithInputLimit(
      "application",
      maximum,
    );
    const initial = await client.listTools();
    const readPage = async (args: Record<string, unknown>) =>
      DISCOVER_TOOLS.outputSchema.parse(
        (await call("discover_tools", args)).structuredContent,
      );
    const preview = await readPage({ load: false });
    const names = preview.tools.map(({ name }) => name);
    expect(names).toHaveLength(3);
    expect(await client.listTools()).toEqual(initial);
    if (maximum === 1) {
      expect(preview.next_step).toContain("query");
      expect(preview.next_step).toContain("other matches");
      const [first] = names;
      const page = await readPage({ query: first });
      expect(page.tools[0]).toMatchObject({
        name: first,
        input_schema: expect.any(Object),
      });
      return;
    }

    if (maximum <= names.length) {
      await recovery("discover_tools", { names });
      expect(await client.listTools()).toEqual(initial);
      expect(preview.next_step).toContain(`up to ${String(maximum - 1)} exact`);
    } else expect(preview.next_step).toContain("with the exact names");

    for (let index = 0; index < names.length; index += maximum - 1) {
      const batch = names.slice(index, index + maximum - 1);
      const page = await readPage({ names: batch });
      expect(page.tools.map(({ name }) => name)).toEqual(batch);
      expect(
        page.tools.every(({ input_schema }) => input_schema !== undefined),
      ).toBe(true);
    }
  },
);

const comparison = "compare_web_captures";
const importTool = "import_evidence_bundle";

it.each(["browser", "browser,session"])(
  "limits oversized input recovery to the tools available in %s",
  async (families) => {
    const { client, call, recovery } = await connectWithInputLimit(
      families,
      64,
    );
    const load = async (tool: string) =>
      expect(
        (await call("discover_tools", { names: [tool] })).isError,
      ).not.toBe(true);
    await load(comparison);
    const recover = async () => {
      const action = await recovery(comparison, {
        before: { inspection: Array(64).fill(0) },
      });
      expect(action).toContain("retained-evidence");
      return action;
    };
    const initial = await client.listTools();
    const action = await recover();
    expect(await client.listTools()).toEqual(initial);
    if (families === "browser") {
      expect(action).not.toMatch(/import_evidence_bundle|discover_tools/u);
      return;
    }
    expect(action).toContain("discover_tools");
    expect(action).toContain(importTool);
    await load(importTool);
    const loaded = await recover();
    expect(loaded).toContain(importTool);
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
  const { client, call, discover, recovery } = await connectWithInputLimit(
    "browser,session",
    1,
  );
  await discover(comparison);
  const compare = () => recovery(comparison, captureComparison);
  const initial = await client.listTools();
  const before = await compare();
  await recovery("discover_tools", { names: [importTool] });
  expect(await client.listTools()).toEqual(initial);

  await discover(importTool);
  const directory = await createTestTempDirectory("rea-mcp-minimum-input-");
  const path = join(directory, "evidence.json");
  await writeFile(path, serializeEvidenceBundle(createEvidenceBundle([])));
  expect((await call(importTool, { path })).isError).not.toBe(true);
  const after = await compare();

  for (const action of [before, after]) {
    expect(action).not.toMatch(
      /retained-evidence|import_evidence_bundle|discover_tools/u,
    );
    expect(action).toContain("REA_MCP_MAX_INPUT_ELEMENTS");
  }
});

it.each([2, 3])(
  "checks whether a retained-reference field fits an allowance of %i elements",
  async (maximum) => {
    const { discover, recovery } = await connectWithInputLimit(
      "browser,session",
      maximum,
    );
    await discover(comparison);
    const action = await recovery(comparison, captureComparison);
    expect(action).toContain("REA_MCP_MAX_INPUT_ELEMENTS");
    if (maximum === 2) {
      expect(action).not.toMatch(
        /retained-evidence|import_evidence_bundle|discover_tools/u,
      );
      return;
    }
    expect(action).toContain("retained-evidence");
    expect(action).toContain("parent_evidence_id");
  },
);

it.each([1, 4, 5])(
  "checks Evidence-file view recovery against an allowance of %i elements",
  async (maximum) => {
    const { call, discover, recovery } = await connectWithInputLimit(
      "application",
      maximum,
    );
    const viewTool = "inspect_analysis_view";
    await discover(viewTool);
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
    const action = await recovery(viewTool, {
      source,
      view: { kind: "evidence-json", ...(maximum === 5 ? { limit: 1 } : {}) },
    });
    expect(action).toContain("REA_MCP_MAX_INPUT_ELEMENTS");
    if (maximum < 5)
      expect(action).not.toMatch(/evidence-file|retained-evidence/u);
    else expect(action).toContain("evidence-file");
  },
);

it("recommends views alone, or application once when settings are also excluded", async () => {
  const { call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: "managed,session",
    REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
  });
  for (const [names, families] of [
    [["inspect_analysis_view"], "managed,session,views"],
    [
      ["inspect_analysis_view", "inspect_analysis_settings"],
      "managed,session,application",
    ],
    [
      ["inspect_analysis_settings", "inspect_analysis_view"],
      "managed,session,application",
    ],
  ] as const) {
    const { remediation } = parseMcpToolError(
      await call("discover_tools", { names }),
    ).error;
    expect(remediation.action).toContain(`--tool-families ${families}.`);
    if (names.length === 1)
      await expect(call(names[0], {})).rejects.toThrow(remediation.action);
  }
});
