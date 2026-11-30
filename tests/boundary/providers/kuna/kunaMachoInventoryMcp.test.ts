import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { AnalysisProviderRegistry } from "../../../../src/application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../../../../src/application/binary/BinarySessionComposition.js";
import { analysisViewResultSchema } from "../../../../src/domain/analysisView/analysisViewResult.js";
import {
  DECOMPILE_DIRECTORY_INDEX_NAME,
  decompileDirectoryIndexSchema,
} from "../../../../src/contracts/decompileDirectory.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";
import { KunaProvider } from "../../../../src/kuna/KunaProvider.js";
import { createServer } from "../../../../src/server/createServer.js";
import { parseMcpToolError } from "../../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { mcpTest, type TestMcp } from "../../../support/mcp/mcpFixture.js";
import {
  fakeKunaCalls,
  writeFakeKuna,
  type FakeKunaBehavior,
} from "./fakeKuna.js";
import {
  MACHO_FUNCTIONS,
  MACHO_INVENTORY_ENTRIES,
  machoInventoryImage,
} from "./kunaMachoFixture.js";

const test = mcpTest.skipIf(process.platform === "win32");

const UNPLACED =
  "1 Kuna inventory entry lies outside every Mach-O section and the header, so REA cannot tell whether it is code or data and keeps it.";
const UNREADABLE =
  "REA could not read the target's Mach-O section table (sections __TEXT,__text and __TEXT,__stubs overlap), so Kuna's inventory is kept unclassified and may include data symbols.";

const classificationCaveats = (limitations: readonly string[]) =>
  limitations.filter((limitation) => limitation.includes("Mach-O"));

/** An MCP session on a Kuna-backed synthetic Mach-O. */
const machoSession = async (
  mcp: TestMcp,
  prefix: string,
  image: Uint8Array = machoInventoryImage(),
  behavior: FakeKunaBehavior = {},
) => {
  const root = await createTestTempDirectory(prefix);
  const kuna = await writeFakeKuna(root, {
    functions: MACHO_FUNCTIONS,
    inventoryEntries: MACHO_INVENTORY_ENTRIES,
    inventoryImports: false,
    ...behavior,
  });
  const target = join(root, "program");
  await writeFile(target, image);
  const session = composeBinarySession(
    new AnalysisProviderRegistry(
      [
        new KunaProvider(
          { REA_KUNA_COMMAND: kuna, REA_KUNA_CACHE_DIR: join(root, "cache") },
          { platform: process.platform },
        ),
      ],
      "kuna",
    ),
  );
  const client = await mcp.connect(createServer({ kind: "session", session }));
  const call = async (name: string, arguments_: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: arguments_ });
    if (response.isError === true)
      throw new Error(`${name} failed: ${JSON.stringify(response)}`);
    return response.structuredContent;
  };
  const observe = async (name: string, arguments_: Record<string, unknown>) =>
    parseEvidence(await call(name, arguments_));
  await call("open_binary", { path: target });
  return { root, kuna, client, observe };
};

test("keeps Mach-O data symbols out of listings, overviews and decompile_all", async ({
  mcp,
}) => {
  const { root, kuna, client, observe } = await machoSession(
    mcp,
    "rea-kuna-macho-mcp-",
  );
  const listed = await observe("list_procedures", {});
  expect(listed.normalized_result).toEqual([
    { address: "0x100000400", value: "main" },
    { address: "0x100000440", value: "helper" },
    { address: "0x100000480", value: "puts" },
    { address: "0x100004000", value: "puts" },
    { address: "0x10000c010", value: "linkedit_entry" },
  ]);
  const omitted = listed.limitations.find((limitation) =>
    limitation.startsWith("Kuna's inventory also lists 5 entries"),
  );
  expect(omitted).toBeDefined();

  const refused = await client.callTool({
    name: "procedure_pseudo_code",
    arguments: { procedure: "global_count" },
  });
  expect(refused.isError).toBe(true);
  expect(parseMcpToolError(refused).error).toMatchObject({
    category: "invalid_input",
    message: expect.stringContaining(
      "lies in __DATA,__data, a Mach-O section whose attributes declare no instructions",
    ),
  });

  // Composed workflows count and decompile only the listed entries, and
  // keep the listing's account of what it omitted.
  const overview = await observe("binary_overview", {});
  expect(overview.normalized_result).toMatchObject({ procedure_count: 5 });
  expect(overview.limitations).toContainEqual(
    expect.stringContaining(omitted!),
  );
  const output = join(root, "out");
  const exported = await observe("decompile_all", {
    output_directory: output,
  });
  expect(exported.normalized_result).toMatchObject({
    counts: { selected: 5, written: 2, failed: 3 },
  });
  expect(exported.limitations).toContainEqual(
    expect.stringContaining(omitted!),
  );
  expect((await readdir(join(output, "functions"))).sort()).toEqual([
    "0x100000400.c",
    "0x100000440.c",
  ]);
  // Only the real functions reached Kuna's single-function decompiler.
  expect(
    (await fakeKunaCalls(kuna))
      .filter(({ argv }) => argv[0] === "decompile")
      .map(({ argv }) => argv[2]),
  ).not.toContain("0x100008000");
  // Each function's record keeps the caveats of the reads it used.
  const index = decompileDirectoryIndexSchema.parse(
    JSON.parse(
      await readFile(join(output, DECOMPILE_DIRECTORY_INDEX_NAME), "utf8"),
    ),
  );
  const records = new Map(
    index.functions.map((record) => [record.address, record]),
  );
  expect(records.get("0x10000c010")?.limitations).toContain(UNPLACED);
  expect(
    classificationCaveats(records.get("0x100000440")?.limitations ?? []),
  ).toEqual([]);
});

test("keeps an unplaced entry's classification caveat on direct answers", async ({
  mcp,
}) => {
  const { observe } = await machoSession(mcp, "rea-kuna-macho-unplaced-mcp-");
  // Waiting for assembly completes the export, so later text reads use it.
  const assembly = await observe("procedure_assembly", { procedure: "main" });
  expect(classificationCaveats(assembly.limitations)).toEqual([]);
  const code = await observe("procedure_pseudo_code", { procedure: "main" });
  expect(classificationCaveats(code.limitations)).toEqual([]);
  const helper = await observe("procedure_address", { procedure: "helper" });
  expect(classificationCaveats(helper.limitations)).toEqual([]);

  const unplaced = await observe("procedure_pseudo_code", {
    procedure: "linkedit_entry",
  });
  expect(unplaced.normalized_result).toBeNull();
  expect(classificationCaveats(unplaced.limitations)).toEqual([UNPLACED]);
  const located = await observe("procedure_address", {
    procedure: "0x10000c010",
  });
  expect(located.normalized_result).toBe("0x10000c010");
  expect(classificationCaveats(located.limitations)).toEqual([UNPLACED]);
});

test("keeps an unreadable section table's caveat on direct answers", async ({
  mcp,
}) => {
  // Admission accepts the image, but its section table claims __text runs
  // into __stubs, so REA cannot say which content an address holds.
  const image = machoInventoryImage();
  const text = image.indexOf("__text\0", 0, "latin1");
  image.writeBigUInt64LE(0x90n, text + 40);
  const { observe } = await machoSession(
    mcp,
    "rea-kuna-macho-unreadable-mcp-",
    image,
  );
  for (const [operation, procedure] of [
    ["procedure_pseudo_code", "main"],
    ["procedure_assembly", "main"],
    ["procedure_address", "helper"],
    ["procedure_callers", "main"],
  ] as const) {
    const answer = await observe(operation, { procedure });
    expect(classificationCaveats(answer.limitations), operation).toEqual([
      UNREADABLE,
    ]);
  }
});

test("recovers only an explicitly selected, evidenced Mach-O call destination", async ({
  mcp,
}) => {
  const destination = "0x1000004a4";
  const control = "0x1000004a8";
  const { client, kuna, observe } = await machoSession(
    mcp,
    "rea-kuna-call-destination-",
    machoInventoryImage(),
    {
      standaloneFunctions: [
        { name: "called", addr: destination },
        { name: "would_decode_data", addr: control },
      ],
      incomingRows: {
        [destination]: [
          {
            caller: 0x100000400,
            from: 0x100000408,
            kind: "call",
            instruction: `bl ${destination}`,
          },
        ],
        [control]: [
          {
            caller: 0x100000400,
            from: 0x10000040c,
            kind: "call",
            instruction: "blr x8",
          },
          {
            caller: 0x100000420,
            from: 0x100000424,
            kind: "call",
            instruction: `bl ${control}`,
          },
          {
            caller: 0x100000400,
            from: 0x100000410,
            kind: "data",
            instruction: `bl ${control}`,
          },
        ],
      },
    },
  );
  const recover = () =>
    observe("procedure_pseudo_code", {
      procedure: destination,
      analysis: "call_destination",
    });
  const first = await recover();
  expect(first.normalized_result).toEqual(
    expect.stringContaining("int called(void)"),
  );
  const bundle = await client.callTool({
    name: "get_evidence_bundle",
    arguments: {},
  });
  expect(bundle.structuredContent).toMatchObject({
    result: {
      records: expect.arrayContaining([
        expect.objectContaining({
          evidence_id: first.evidence_links[0],
          operation: "kuna:direct-call-destination",
        }),
      ]),
    },
  });
  expect(first.raw_result).toMatchObject({
    source: { kind: "single-function" },
    project_export: { state: "not-started" },
    references: {
      kind: "kuna-direct-call-destination",
      section: "__TEXT,__const",
      call: {
        from_address: "0x100000408",
        caller_address: "0x100000400",
        to_address: destination,
        instruction: `bl ${destination}`,
      },
      xrefs_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    },
  });
  expect(first.limitations.join(" ")).toContain(
    "does not establish a discovered procedure",
  );
  for (const procedure of [control, "0x100008000", "main"]) {
    expect(
      (
        await client.callTool({
          name: "procedure_pseudo_code",
          arguments: { procedure, analysis: "call_destination" },
        })
      ).isError,
      procedure,
    ).toBe(true);
  }
  expect(
    (
      await client.callTool({
        name: "procedure_pseudo_code",
        arguments: { procedure: destination },
      })
    ).isError,
  ).toBe(true);
  await observe("procedure_assembly", { procedure: "main" });
  const afterExport = await recover();
  expect(afterExport.normalized_result).toEqual(first.normalized_result);
  expect(afterExport.raw_result).toMatchObject({
    source: { kind: "single-function" },
  });
  const listed = await observe("list_procedures", {});
  expect(listed.normalized_result).not.toContainEqual(
    expect.objectContaining({ address: destination }),
  );
  expect(
    (await fakeKunaCalls(kuna))
      .filter(({ argv }) => argv[0] === "decompile")
      .map(({ argv }) => argv[2]),
  ).toEqual([destination, destination]);
});

test.for([
  { failure: "command failure", hang: false },
  { failure: "timeout", hang: true },
])(
  "preserves the admitted direct call after a standalone $failure",
  async ({ hang }, { mcp }) => {
    const destination = "0x1000004a4";
    const { client } = await machoSession(
      mcp,
      "rea-kuna-call-destination-failure-",
      machoInventoryImage(),
      {
        ...(hang ? { decompile: "hang" } : {}),
        incomingRows: {
          [destination]: [
            {
              caller: 0x100000400,
              from: 0x100000408,
              kind: "call",
              instruction: `bl ${destination}`,
            },
          ],
        },
      },
    );
    if (hang) {
      for (const [name, arguments_] of [
        ["list_procedures", {}],
        ["xrefs", { address: destination }],
      ] as const) {
        expect(
          (await client.callTool({ name, arguments: arguments_ })).isError,
        ).not.toBe(true);
      }
      const updated = await client.callTool({
        name: "update_analysis_settings",
        arguments: {
          changes: [
            { setting: "kuna.function_timeout_ms", action: "set", value: 300 },
          ],
        },
      });
      expect(updated.isError).not.toBe(true);
    }
    const failed = await client.callTool({
      name: "procedure_pseudo_code",
      arguments: { procedure: destination, analysis: "call_destination" },
    });
    expect(failed.isError).toBe(true);
    const error = parseMcpToolError(failed).error;
    if (hang) expect(error).toMatchObject({ code: "provider_timeout" });
    else expect(error.message).toContain("no function at");
    expect(error).toMatchObject({
      details: {
        partial_observation: {
          operation: "kuna:direct-call-destination",
          normalized_result: {
            call: {
              from_address: "0x100000408",
              to_address: destination,
            },
            xrefs_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
          },
        },
      },
    });
  },
);

test("pages opted-in Kuna structure and retains a successful sibling when outbound references fail", async ({
  mcp,
}) => {
  const { client, kuna, observe } = await machoSession(
    mcp,
    "rea-kuna-structure-mcp-",
    machoInventoryImage(),
    {
      flow: "unresolved",
      outgoingXrefs: "not-json",
      pointerAliasReferences: true,
    },
  );
  const legacy = await observe("analyze_function", {
    procedure: "main",
    detail: "complete",
  });
  expect(legacy.normalized_result).not.toHaveProperty("scoped_coverage");
  expect(
    (await fakeKunaCalls(kuna)).some(
      ({ argv }) => argv[0] === "raw-pcode" || argv[0] === "xrefs",
    ),
  ).toBe(false);
  const summary = await client.callTool({
    name: "analyze_function",
    arguments: { procedure: "main", include_structure: true },
  });
  expect(summary.isError, JSON.stringify(summary.content)).not.toBe(true);
  const result = parseEvidence(summary.structuredContent).normalized_result;
  expect(result).toMatchObject({
    summary: {
      scoped_coverage: {
        cfg: {
          status: "partial",
          scope: "bounded-reachability",
          source: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) },
        },
        incoming_references: { status: "partial", scope: "exact-target" },
        outgoing_references: { status: "unknown" },
      },
      counts: {
        basic_blocks: 1,
        incoming_references: 2,
        outgoing_references: null,
      },
    },
  });
  if (result === null || typeof result !== "object" || Array.isArray(result))
    throw new Error("Missing summary");
  const source = {
    kind: "retained-evidence",
    evidence_id: result.parent_evidence_id,
  };
  const page = await observe("inspect_analysis_view", {
    source,
    view: {
      kind: "native",
      facet: "basic_blocks",
      limit: 1,
    },
  });
  expect(page.normalized_result).toMatchObject({
    source_coverage: { status: "partial" },
    item: [
      { successors: [], successor_edges: [{ kind: "indirect", target: null }] },
    ],
  });
  const pointers = await observe("inspect_analysis_view", {
    source,
    view: {
      kind: "native",
      facet: "incoming_references",
      offset: 1,
      limit: 1,
    },
  });
  expect(pointers.normalized_result).toMatchObject({
    source_coverage: { scope: "exact-target" },
    item: [
      {
        classification: {
          kind: "pointer",
          width_bytes: 8,
          provenance: "dynamic-relocations",
        },
      },
    ],
  });
});

test("retains typed CFG timeout recovery alongside successful references", async ({
  mcp,
}) => {
  const { client, observe } = await machoSession(
    mcp,
    "rea-kuna-structure-timeout-",
    machoInventoryImage(),
    { flow: "hang", pointerAliasReferences: true },
  );
  const timeout = 500;
  const updated = await client.callTool({
    name: "update_analysis_settings",
    arguments: {
      changes: [
        { setting: "kuna.function_timeout_ms", action: "set", value: timeout },
      ],
    },
  });
  expect(updated.isError).not.toBe(true);
  const result = await observe("analyze_function", {
    procedure: "main",
    include_structure: true,
    detail: "complete",
  });
  expect(result.normalized_result).toMatchObject({
    scoped_coverage: {
      cfg: {
        status: "unknown",
        reason: expect.stringContaining(
          `kuna.function_timeout_ms (${timeout} ms)`,
        ),
      },
      incoming_references: {
        status: "partial",
        source: { producer: "kuna:xrefs-to" },
      },
      outgoing_references: {
        status: "partial",
        source: { producer: "kuna:xrefs-from" },
      },
    },
    incoming_references: expect.arrayContaining([
      expect.objectContaining({
        classification: expect.objectContaining({ kind: "pointer" }),
      }),
    ]),
  });
  expect(result.raw_result).toMatchObject({
    structure_sources: {
      cfg: null,
      incoming_references: { direction: "to" },
      outgoing_references: { direction: "from" },
      failures: {
        cfg: {
          code: "provider_timeout",
          retryable: true,
          details: {
            limit: {
              setting: "kuna.function_timeout_ms",
              effective_value: timeout,
              source: "runtime",
              unit: "ms",
            },
          },
          remediation: {
            action: expect.stringContaining("update_analysis_settings"),
          },
          recovery: { kind: "inspect_timeout_state", timeout_ms: timeout },
        },
      },
    },
  });
});

test("retains bounded enrichment failure output in complete Evidence", async ({
  mcp,
}) => {
  const { client, observe } = await machoSession(
    mcp,
    "rea-kuna-structure-diagnostic-",
    machoInventoryImage(),
    { flow: "diagnostic-exit", pointerAliasReferences: true },
  );
  const summary = await observe("analyze_function", {
    procedure: "main",
    include_structure: true,
  });
  expect(summary.normalized_result).toMatchObject({
    summary: {
      scoped_coverage: {
        cfg: { status: "unknown" },
        incoming_references: { status: "partial" },
        outgoing_references: { status: "partial" },
      },
    },
  });
  expect(JSON.stringify(summary)).not.toContain("flow tail");
  expect(JSON.stringify(summary)).not.toContain("y".repeat(1024));
  const { parent_evidence_id } = summary.normalized_result as {
    parent_evidence_id: string;
  };
  const bundle = await client.callTool({
    name: "get_evidence_bundle",
    arguments: {
      detail: "records",
      filters: { evidence_id: parent_evidence_id },
    },
  });
  expect(bundle.isError, JSON.stringify(bundle.content)).not.toBe(true);
  expect(bundle.structuredContent).toMatchObject({
    result: {
      records: [
        {
          evidence_id: parent_evidence_id,
          raw_result: {
            structure_sources: {
              failures: {
                cfg: {
                  code: "execution_failure",
                  message: expect.stringContaining("See complete Evidence"),
                  details: {
                    captured_output: {
                      stdout: "x".repeat(4087) + "flow tail",
                      stderr: "flow diagnostic " + "y".repeat(40 * 1024),
                      stdout_bytes: 5009,
                      stderr_bytes: 16 + 40 * 1024,
                      truncated: true,
                      exit_code: 7,
                      signal: null,
                    },
                  },
                },
              },
            },
          },
        },
      ],
    },
  });
});

test.for([
  {
    behavior: { flow: "malformed" },
    facet: "cfg",
    sibling: "incoming_references",
    capture: {
      stdout: "x".repeat(4083) + "not flow JSON",
      stdout_bytes: 5013,
      stderr: "malformed flow diagnostic",
      stderr_bytes: 25,
      truncated: true,
      exit_code: 0,
    },
  },
  {
    behavior: { flow: "false-decode-failure" },
    facet: "cfg",
    sibling: "outgoing_references",
    capture: {
      stdout: expect.stringContaining('"complete":true'),
      stderr: "invalid exit-one flow",
      truncated: false,
      exit_code: 1,
    },
  },
  {
    behavior: { xrefs: "not-json" },
    facet: "incoming_references",
    sibling: "outgoing_references",
    capture: {
      stdout: "not xref JSON",
      stdout_bytes: 13,
      stderr_bytes: 0,
      truncated: false,
      exit_code: 0,
    },
  },
  {
    behavior: { outgoingXrefs: "miscounted" },
    facet: "outgoing_references",
    sibling: "incoming_references",
    capture: {
      stdout: expect.stringContaining('"direction":"from","count":2'),
      truncated: false,
      exit_code: 0,
    },
  },
] as const)(
  "retains post-command diagnostics for $behavior",
  async ({ behavior, facet, sibling, capture }, { mcp }) => {
    const { observe } = await machoSession(
      mcp,
      "rea-kuna-structure-validation-diagnostic-",
      machoInventoryImage(),
      behavior,
    );
    const record = await observe("analyze_function", {
      procedure: "main",
      include_structure: true,
      detail: "complete",
    });
    expect(record.normalized_result).toMatchObject({
      scoped_coverage: {
        [facet]: { status: "unknown" },
        [sibling]: { status: "partial" },
      },
    });
    expect(record.raw_result).toMatchObject({
      structure_sources: {
        failures: {
          [facet]: {
            details: { captured_output: { signal: null, ...capture } },
          },
        },
      },
    });
  },
);

test("retains a streamed call-graph validation failure alongside acquired structure", async ({
  mcp,
}) => {
  const { observe } = await machoSession(
    mcp,
    "rea-kuna-structure-graph-validation-",
    machoInventoryImage(),
    { graph: "miscounted", graphDiagnostic: "call graph diagnostic" },
  );
  const record = await observe("analyze_function", {
    procedure: "main",
    include_structure: true,
    detail: "complete",
  });
  expect(record.normalized_result).toMatchObject({
    scoped_coverage: {
      cfg: { status: "complete-within-window" },
      incoming_references: { status: "partial" },
    },
  });
  expect(record.raw_result).toMatchObject({
    structure_sources: {
      failures: {
        relationships: {
          details: {
            captured_output: {
              stdout: "",
              stdout_bytes: expect.any(Number),
              stderr: "call graph diagnostic",
              stderr_bytes: 21,
              truncated: true,
              exit_code: 0,
            },
          },
        },
      },
    },
  });
});

test("limits large enriched MCP reference pages by bytes and resumes at the next row", async ({
  mcp,
}) => {
  const { observe } = await machoSession(
    mcp,
    "rea-kuna-structure-page-budget-",
    machoInventoryImage(),
    { extraXrefSources: Array.from({ length: 4000 }, (_, i) => 0x5000 + i) },
  );
  const result = (
    await observe("analyze_function", {
      procedure: "main",
      include_structure: true,
    })
  ).normalized_result as { parent_evidence_id: string };
  const source = {
    kind: "retained-evidence",
    evidence_id: result.parent_evidence_id,
  };
  const getPage = async (offset: number) =>
    (
      await observe("inspect_analysis_view", {
        source,
        view: {
          kind: "native",
          facet: "incoming_references",
          offset,
          limit: 5000,
        },
      })
    ).normalized_result as {
      coverage: { next_offset: number | null; total: number };
      source_coverage: { status: string };
      item: { source_address: string }[];
    };
  const first = await getPage(0);
  expect(first.source_coverage.status).toBe("partial");
  expect(first.coverage.total).toBe(4001);
  expect(first.item.length).toBeGreaterThan(0);
  expect(first.item.length).toBeLessThan(4001);
  expect(first.coverage.next_offset).toBe(first.item.length);
  const second = await getPage(first.item.length);
  expect(second.item[0]?.source_address).toBe(
    `0x${(0x5000 + first.item.length - 1).toString(16)}`,
  );
});

test("recovers projected Kuna reference rows after raising the runtime budget", async ({
  mcp,
}) => {
  const { client, kuna, observe } = await machoSession(
    mcp,
    "rea-kuna-structure-projection-budget-",
    machoInventoryImage(),
    {
      extraXrefSources: Array.from(
        { length: 12 },
        (_, index) => 0x5000 + index,
      ),
      pointerAliasReferences: true,
    },
  );
  const analyze = () =>
    observe("analyze_function", { procedure: "main", include_structure: true });
  const incoming = async ({
    normalized_result,
  }: Awaited<ReturnType<typeof analyze>>) => {
    const summary = normalized_result as { parent_evidence_id: string };
    const page = await observe("inspect_analysis_view", {
      source: {
        kind: "retained-evidence",
        evidence_id: summary.parent_evidence_id,
      },
      view: { kind: "native", facet: "incoming_references", limit: 50 },
    });
    const result = analysisViewResultSchema.parse(page.normalized_result);
    if (result.kind !== "native")
      throw new Error("Expected a native reference page");
    return result;
  };
  const baseline = await incoming(await analyze());
  expect(baseline).toMatchObject({
    coverage: { total: 14, next_offset: null },
    source_coverage: { status: "partial" },
  });
  const setting = "kuna.reference_projection_bytes";
  const inspected = await client.callTool({
    name: "inspect_analysis_settings",
    arguments: { settings: [setting] },
  });
  expect(inspected.structuredContent).toMatchObject({
    settings: [
      {
        setting,
        default_value: 16 * 1024 * 1024,
        value: 16 * 1024 * 1024,
        minimum: 1024,
        maximum: 32 * 1024 * 1024,
        source: "default",
        applies_at: "next_operation",
      },
    ],
  });
  const set = async (value: number) => {
    const result = await client.callTool({
      name: "update_analysis_settings",
      arguments: { changes: [{ setting, action: "set", value }] },
    });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  };
  await set(1024);
  const limited = await analyze();
  const limitedPage = await incoming(limited);
  const retained = limitedPage.coverage.total;
  expect(retained).toBeGreaterThan(0);
  expect(retained).toBeLessThan(baseline.coverage.total);
  expect(
    Buffer.byteLength(JSON.stringify(limitedPage.item)),
  ).toBeLessThanOrEqual(1024);
  const projection = {
    omitted_rows: baseline.coverage.total - retained,
    limit: { setting, effective_value: 1024, source: "runtime", unit: "bytes" },
    remediation: {
      action: expect.stringContaining("update_analysis_settings"),
    },
  };
  expect(limited.normalized_result).toMatchObject({
    summary: { scoped_coverage: { incoming_references: projection } },
  });
  expect(limitedPage).toMatchObject({
    coverage: { next_offset: null },
    source_coverage: { ...baseline.source_coverage, ...projection },
  });
  await set(16 * 1024);
  const recovered = await incoming(await analyze());
  expect(recovered).toMatchObject({
    coverage: baseline.coverage,
    item: baseline.item,
    source_coverage: baseline.source_coverage,
  });
  expect(await incoming(limited)).toEqual(limitedPage);
  expect(
    (await fakeKunaCalls(kuna)).filter(({ argv }) => argv[0] === "xrefs"),
  ).toHaveLength(2);
});
