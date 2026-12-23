import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import * as byteBoundedRows from "../../../src/domain/analysisView/byteBoundedViewRows.js";
import { withCanonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { ANALYSIS_VIEW_TOOL_CONTRACTS } from "../../../src/contracts/analysisViewToolContracts.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { AnalysisOutputError } from "../../../src/domain/analysisErrorCore.js";
import {
  createEvidence,
  parseEvidence,
  type Evidence,
} from "../../../src/domain/evidence.js";
import { createEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { jsonObjectSchema } from "../../../src/domain/jsonValue.js";
import { batchDecompileResultSchema } from "../../../src/domain/native/batchDecompile.js";
import { err, ok } from "../../../src/domain/result.js";
import { GhidraRemoteError } from "../../../src/ghidra/protocol.js";
import { GhidraSessionError } from "../../../src/ghidra/GhidraSessionError.js";
import { createServer } from "../../../src/server/createServer.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { structuredEvidence } from "../../support/mcp/toolResult.js";
import {
  closeEnhancedToolResources,
  connect as connectFixedAnalysis,
} from "./enhancedToolsHarness.js";
import { SUPPORTED_GHIDRA_VERSION } from "../../../src/ghidra/GhidraReleasePolicy.js";
import { connectGhidraMcp, ghidraFixtureResult } from "./ghidraMcpHarness.js";

const MAIN_BODY = "int main(void) { return 0; }";

const EMOJI_BODY = `int emoji(void) { return "${"\u{1F600}".repeat(4)}"; }`;
const NO_BODY_REASON = "Thunk has no decompilable body.";

const SELECTORS = ["main", "0x401005", "main", "emoji", "bodyless", "missing"];
const ENTRIES: Readonly<Record<string, string>> = {
  main: "0x401000",
  "0x401005": "0x401000",
  emoji: "0x402000",
  bodyless: "0x403000",
  unlabeled: "0x404000",
  "label-failure": "0x405000",
};
const LABELS: Readonly<Record<string, string>> = {
  "0x401000": "main",
  "0x402000": "emoji",
  "0x403000": "bodyless",
};
const BODIES: Readonly<Record<string, string>> = {
  "0x401000": MAIN_BODY,
  "0x402000": EMOJI_BODY,
};

const provider = (calls: { count: number }, bodies: typeof BODIES) =>
  ((operation, input) => {
    calls.count++;
    if (operation === "procedure_address") {
      const selector = String(input.procedure);
      const entry = ENTRIES[selector];
      return Promise.resolve(
        entry === undefined
          ? err(
              GhidraSessionError.create(
                "remote",
                `no function: ${selector}`,
                {},
                { remoteCode: "not_found" },
              ),
            )
          : ok(entry),
      );
    }
    if (operation === "address_name")
      return Promise.resolve(
        input.address === "0x405000"
          ? err(GhidraSessionError.create("remote", "label lookup failed"))
          : ok(LABELS[String(input.address)] ?? null),
      );
    if (operation === "procedure_pseudo_code") {
      const body = bodies[String(input.procedure)];
      return Promise.resolve(
        ok(
          body === undefined
            ? { value: null, limitations: [NO_BODY_REASON] }
            : { value: body, limitations: [] },
        ),
      );
    }
    return Promise.resolve(ok(ghidraFixtureResult(operation, input)));
  }) satisfies NonNullable<Parameters<typeof connectGhidraMcp>[1]>;

const [inspectAnalysisViewContract] = ANALYSIS_VIEW_TOOL_CONTRACTS.filter(
  ({ name }) => name === "inspect_analysis_view",
);
if (inspectAnalysisViewContract === undefined)
  throw new Error("Missing inspect_analysis_view contract");

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

const ADVERTISED_OUTPUTS = ["batch_decompile", "inspect_analysis_view"];

const connect = async (
  profile: "compact",
  options: {
    readonly budget?: number;
    readonly bodies?: typeof BODIES;
    readonly execute?: Parameters<typeof connectGhidraMcp>[1];
  } = {},
) => {
  const calls = { count: 0 };
  const harness = await connectGhidraMcp(
    `batch-decompile-views-${profile}`,
    options.execute ?? provider(calls, options.bodies ?? BODIES),
    {
      environment: {
        REA_MCP_INPUT_SCHEMA_PROFILE: profile,
        REA_MCP_OUTPUT_SCHEMA_PROFILE: profile,
      },
      schemaValidator: schemaValidation,
      ...(options.budget === undefined
        ? {}
        : { delivery: createToolResultDelivery(options.budget) }),
    },
  );
  onTestFinished(() => harness.close());
  const { tools } = await harness.mcp.listTools();
  const advertisedTools = new Map(
    ADVERTISED_OUTPUTS.map((name) => {
      const advertised = tools.find((tool) => tool.name === name);
      if (advertised === undefined)
        throw new Error(`${name} advertises no output schema`);
      return [name, advertised] as const;
    }),
  );
  const reply = async (name: string, args: Record<string, unknown>) => {
    const toolDefinition = advertisedTools.get(name);
    return z
      .custom<CallToolResult>()
      .parse(
        await harness.mcp.callTool(
          { name, arguments: args },
          toolDefinition === undefined
            ? {}
            : { toolDefinition: withCanonicalOutputSchema(toolDefinition) },
        ),
      );
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await reply(name, args);
    return { evidence: structuredEvidence(result), result };
  };
  return { ...harness, calls, reply, call };
};

type Harness = Awaited<ReturnType<typeof connect>>;

const viewOf = (evidence: Evidence) =>
  z.looseObject({}).parse(evidence.normalized_result);

const retained = (evidenceId: string) => ({
  kind: "retained-evidence",
  evidence_id: evidenceId,
});

const view = async (
  { call }: Harness,
  parentId: string,
  selected: Record<string, unknown>,
) =>
  viewOf(
    (
      await call("inspect_analysis_view", {
        source: retained(parentId),
        view: { kind: "batch-decompile", ...selected },
      })
    ).evidence,
  );

const rowIndices = (page: Record<string, unknown>) =>
  z
    .array(z.looseObject({ index: z.number() }))
    .parse(page.items)
    .map(({ index }) => index);

const readBody = async (
  harness: Harness,
  parentId: string,
  index: number,
  limit?: number,
) => {
  let text = "";
  let pages = 0;
  const nextOffsets: (number | null)[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = await view(harness, parentId, {
      collection: "pseudocode",
      index,
      offset,
      ...(limit === undefined ? {} : { limit }),
    });
    text += z.looseObject({ text: z.string() }).parse(page.item).text;
    offset = z
      .looseObject({ next_offset: z.number().nullable() })
      .parse(page.coverage).next_offset;
    nextOffsets.push(offset);
    pages++;
  }
  return { text, pages, nextOffsets };
};

const invalidIssue = (message: string) => ({
  code: "invalid_request",
  details: {
    issues: expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining(message) }),
    ]),
  },
});

it.each(["compact"] as const)(
  "selects retained batch rows and bodies from a summary without repeating analysis (%s)",
  async (profile) => {
    const harness = await connect(profile);
    const reply = await harness.call("batch_decompile", {
      addresses: SELECTORS,
      detail: "summary",
    });
    const summary = viewOf(reply.evidence);
    const parentId = z.string().parse(summary.parent_evidence_id);
    const parent = parseEvidence(harness.session.evidenceById(parentId));

    expect(parent.parameters).toEqual({ addresses: SELECTORS });
    expect(
      batchDecompileResultSchema.parse(parent.normalized_result),
    ).toMatchObject({ total: 6, succeeded: 4, failed: 2 });
    expect(JSON.stringify(reply.result)).not.toContain("int main");
    expect(reply.evidence.evidence_links).toEqual([parentId]);
    expect(reply.evidence.limitations).toEqual(
      expect.arrayContaining(parent.limitations),
    );
    expect(summary).toMatchObject({
      kind: "summary",
      parent_operation: "batch_decompile",
      summary: {
        batch: { total: 6, succeeded: 4, failed: 2, remaining: 0 },
        source_provider: parent.provider,
        source_analysis_profile_digest: parent.analysis_profile?.digest,
        decompiling_provider: {
          id: "ghidra",
          version: SUPPORTED_GHIDRA_VERSION,
        },
        procedures: {
          distinct_resolved: 3,
          unknown_identity: 1,
          label_unavailable: 0,
        },
        pseudocode: {
          code_units: MAIN_BODY.length * 3 + EMOJI_BODY.length,
          largest: { index: 3, code_units: EMOJI_BODY.length },
        },
      },
    });
    expect(summary.unknowns).toEqual([
      expect.stringContaining("1 items have unknown procedure identity"),
      expect.stringContaining("Evidence limitations aggregate"),
    ]);
    const callsAfterBatch = harness.calls.count;

    expect(
      viewOf(
        (
          await harness.call("inspect_analysis_view", {
            source: retained(parentId),
            view: { kind: "summary" },
          })
        ).evidence,
      ).summary,
    ).toEqual(summary.summary);

    const index = await view(harness, parentId, { collection: "items" });
    expect(JSON.stringify(index.items)).not.toContain("int main");
    expect(index).toMatchObject({
      unknowns: summary.unknowns,
      batch: { total: 6, succeeded: 4, failed: 2, remaining: 0 },
      coverage: { total: 6, exhausted: true },
    });
    expect(index.items).toMatchObject([
      {
        index: 0,
        address: "main",
        procedure: { status: "resolved", address: "0x401000", name: "main" },
        status: "ok",
        pseudocode_code_units: MAIN_BODY.length,
      },
      { index: 1, address: "0x401005" },
      { index: 2, address: "main" },
      { index: 3, address: "emoji" },
      {
        index: 4,
        status: "unavailable",
        reason: "no_pseudocode",
        limitations: expect.arrayContaining([NO_BODY_REASON]),
      },
      { index: 5, procedure: { status: "unknown" } },
    ]);

    for (const [where, indices] of [
      [{ addresses: ["main"] }, [0, 2]],
      [{ procedure_addresses: ["0x401000"] }, [0, 1, 2]],
      [{ procedure_addresses: ["missing"] }, []],
      [{ statuses: ["unavailable"] }, [4, 5]],
      [{ statuses: ["error"] }, []],
      [{ indices: [5, 3, 3] }, [3, 5]],
      [{ statuses: ["ok"], procedure_addresses: ["0x402000"] }, [3]],
      [{ indices: [] }, []],
      [{ addresses: [] }, []],
      [{ procedure_addresses: [] }, []],
      [{ statuses: [] }, []],
    ] as const)
      expect(
        rowIndices(
          await view(harness, parentId, { collection: "items", where }),
        ),
        JSON.stringify(where),
      ).toEqual(indices);

    const paged = await view(harness, parentId, {
      collection: "items",
      where: { statuses: ["ok"] },
      offset: 1,
      limit: 2,
    });
    expect(rowIndices(paged)).toEqual([1, 2]);
    expect(paged.coverage).toMatchObject({
      status: "page",
      examined: 2,
      total: 4,
      next_offset: 3,
      exhausted: false,
    });

    const selected = await view(harness, parentId, {
      collection: "items",
      where: { indices: [3, 4] },
      include_pseudocode: true,
    });
    expect(selected.items).toMatchObject([
      { index: 3, pseudocode: EMOJI_BODY },
      { index: 4, status: "unavailable" },
    ]);
    expect(JSON.stringify(selected.items)).not.toContain('"pseudocode":null');

    expect(harness.calls.count).toBe(callsAfterBatch);
    expect(harness.session.evidenceById(parentId)).toEqual(parent);
  },
);

it("counts both forms of an unavailable entry label", async () => {
  const harness = await connect("compact");
  const parent = (
    await harness.call("batch_decompile", {
      addresses: ["main", "unlabeled", "label-failure"],
    })
  ).evidence.evidence_id;
  const summary = viewOf(
    (
      await harness.call("inspect_analysis_view", {
        source: retained(parent),
        view: { kind: "summary" },
      })
    ).evidence,
  );
  expect(summary.summary).toMatchObject({
    procedures: {
      distinct_resolved: 3,
      unknown_identity: 0,
      label_unavailable: 2,
    },
  });
  const { items } = await view(harness, parent, { collection: "items" });
  expect(items).toMatchObject([
    { procedure: { name: "main" } },
    { procedure: { name: null } },
    {
      procedure: {
        name: null,
        name_error: { code: "execution_failure", retryable: false },
      },
    },
  ]);
  expect(JSON.stringify(z.array(z.unknown()).parse(items)[1])).not.toContain(
    "name_error",
  );
});

it("pages one body exactly without splitting a Unicode character", async () => {
  const harness = await connect("compact");
  const { evidence } = await harness.call("batch_decompile", {
    addresses: SELECTORS,
  });
  const parent = evidence.evidence_id;
  expect(JSON.stringify(evidence.normalized_result)).toContain("int main");

  const { text, pages, nextOffsets } = await readBody(harness, parent, 3, 31);
  expect(nextOffsets[0]).toBe(30);
  expect(text).toBe(EMOJI_BODY);
  expect(pages).toBeGreaterThan(1);
  expect(
    await view(harness, parent, { collection: "pseudocode", index: 3 }),
  ).toMatchObject({
    item: {
      index: 3,
      address: "emoji",
      procedure: { status: "resolved", address: "0x402000" },
      pseudocode_code_units: EMOJI_BODY.length,
      unit: "utf16-code-units",
    },
    coverage: { total: EMOJI_BODY.length, exhausted: true },
  });

  const refused = async (selected: Record<string, unknown>) =>
    parseMcpToolError(
      await harness.reply("inspect_analysis_view", {
        source: retained(parent),
        view: {
          kind: "batch-decompile",
          collection: "pseudocode",
          ...selected,
        },
      }),
    ).error;
  expect(await refused({ index: 4 })).toMatchObject(
    invalidIssue("Item 4 has status unavailable"),
  );
  expect(await refused({ index: 6 })).toMatchObject(
    invalidIssue("outside this batch of 6"),
  );
  expect(
    await refused({ index: 3, offset: EMOJI_BODY.indexOf("\u{1F600}") + 1 }),
  ).toMatchObject(invalidIssue("splits a UTF-16 surrogate pair"));
});

it("recovers oversized batches and pages through smaller selections of the parent", async () => {
  const budget = 64 * 1024;
  const large = `int main(void) { /*${"x".repeat(budget * 2)}*/ }`;
  const harness = await connect("compact", {
    budget,
    bodies: { "0x401000": large, "0x402000": large },
  });
  const constraint = (result: CallToolResult) => {
    const { error } = parseMcpToolError(result);
    expect(error.code).toBe("resource_constraint");
    const limits = z
      .object({ details: z.object({ reported_limits: jsonObjectSchema }) })
      .parse(error).details.reported_limits;
    return z
      .object({
        name: z.literal("inspect_analysis_view"),
        arguments: inspectAnalysisViewContract.inputSchema,
      })
      .parse(limits.continuation);
  };

  const first = constraint(
    await harness.reply("batch_decompile", {
      addresses: ["main", "emoji", "bodyless"],
      detail: "complete",
    }),
  );
  const source = first.arguments.source;
  if (source.kind !== "retained-evidence") throw new Error("Expected parent");
  expect(first.arguments.view).toEqual({
    kind: "batch-decompile",
    collection: "items",
    where: {},
    include_pseudocode: false,
    offset: 0,
    limit: 64,
  });
  const rows = await harness.call(first.name, first.arguments);
  expect(rowIndices(viewOf(rows.evidence))).toEqual([0, 1, 2]);
  expect(viewOf(rows.evidence).items).toMatchObject([
    { status: "ok" },
    { status: "ok" },
    {
      status: "unavailable",
      reason: "no_pseudocode",
      limitations: expect.arrayContaining([NO_BODY_REASON]),
    },
  ]);
  expect(Buffer.byteLength(JSON.stringify(rows.result))).toBeLessThan(budget);

  const withBodies = {
    kind: "batch-decompile",
    collection: "items",
    include_pseudocode: true,
  };
  const fewer = constraint(
    await harness.reply("inspect_analysis_view", {
      source,
      view: withBodies,
    }),
  );
  expect(fewer.arguments).toMatchObject({
    source,
    view: { ...withBodies, limit: 1 },
  });

  const text = constraint(await harness.reply(fewer.name, fewer.arguments));
  expect(text.arguments).toMatchObject({
    source,
    view: { kind: "batch-decompile", collection: "pseudocode", index: 0 },
  });
  const oversizedPage = constraint(
    await harness.reply("inspect_analysis_view", {
      source,
      view: { ...text.arguments.view, limit: budget * 2 },
    }),
  );
  expect(oversizedPage.arguments).toMatchObject({
    source,
    view: { collection: "pseudocode", index: 0, limit: budget },
  });
  expect((await readBody(harness, source.evidence_id, 0)).text).toBe(large);
});

it("reads the same rows from a bundle and an Evidence file without a provider", async () => {
  const harness = await connect("compact");
  const parent = (
    await harness.call("batch_decompile", { addresses: SELECTORS })
  ).evidence;
  const selected = {
    kind: "batch-decompile",
    collection: "items",
    where: { addresses: ["emoji"] },
    include_pseudocode: true,
  };
  const { items } = viewOf(
    (
      await harness.call("inspect_analysis_view", {
        source: retained(parent.evidence_id),
        view: selected,
      })
    ).evidence,
  );
  expect(items).toMatchObject([{ index: 3, pseudocode: EMOJI_BODY }]);

  const root = await createTestTempDirectory("rea-batch-decompile-view-");
  const bundlePath = join(root, "bundle.json");
  const filePath = join(root, "batch.json");
  await writeFile(bundlePath, JSON.stringify(createEvidenceBundle([parent])));
  await writeFile(filePath, JSON.stringify(parent));
  const { client, close } = await createApplicationMcpHarness({
    session: createTestBinarySession(() => {
      throw new Error("Retained batch views must not open a provider");
    }),
    clientIdentity: { name: "batch-decompile-offline", version: "1.0.0" },
    schemaValidator: schemaValidation,
  });
  onTestFinished(close);
  const imported = await client.callTool({
    name: "import_evidence_bundle",
    arguments: { path: bundlePath },
  });
  expect(imported.isError).not.toBe(true);
  for (const source of [
    retained(parent.evidence_id),
    { kind: "evidence-file", path: filePath },
  ]) {
    const reply = await client.callTool({
      name: "inspect_analysis_view",
      arguments: { source, view: selected },
    });
    expect(viewOf(parseEvidence(reply.structuredContent)).items).toEqual(items);
  }
});

it.each(["procedure name", "provider name"])(
  "returns a bounded file summary when the %s fills the pseudocode page",
  async (oversized) => {
    const artifact = { path: "/fixtures/batch.bin", sha256: "a".repeat(64) };
    const providerName =
      oversized === "provider name"
        ? "x".repeat(ANALYSIS_VIEW_PAGE_BYTES)
        : "Fixture";
    const parent = createEvidence(
      { ...artifact, format: "raw-binary" },
      { id: "fixture", name: providerName, version: "1" },
      {
        operation: "batch_decompile",
        parameters: { addresses: ["main"] },
        result: {
          items: [
            {
              address: "main",
              procedure: {
                status: "resolved",
                address: "0x401000",
                name:
                  oversized === "procedure name"
                    ? "x".repeat(ANALYSIS_VIEW_PAGE_BYTES)
                    : "main",
              },
              status: "ok",
              pseudocode: MAIN_BODY,
              limitations: [],
            },
          ],
          total: 1,
          succeeded: 1,
          failed: 0,
          remaining: 0,
        },
        confidence: "derived",
      },
    );
    const root = await createTestTempDirectory("rea-batch-decompile-view-");
    const path = join(root, "batch.json");
    await writeFile(path, JSON.stringify(parent));
    const { client, close } = await createApplicationMcpHarness({
      session: createTestBinarySession(() => {
        throw new Error("Retained batch views must not open a provider");
      }),
      clientIdentity: {
        name: "batch-decompile-summary-fallback",
        version: "1.0.0",
      },
      schemaValidator: schemaValidation,
    });
    onTestFinished(close);
    const view = {
      kind: "batch-decompile",
      collection: "pseudocode",
      index: 0,
      offset: 0,
      limit: 1,
    };
    const reply = await client.callTool({
      name: "inspect_analysis_view",
      arguments: { source: { kind: "evidence-file", path }, view },
    });
    if (reply.isError) throw new Error(parseMcpToolError(reply).error.message);
    const evidence = parseEvidence(reply.structuredContent);
    expect(evidence.parameters).toMatchObject({ view });
    expect(evidence.evidence_links).toContain(parent.evidence_id);
    const summary = analysisViewResultSchema.parse(evidence.normalized_result);
    expect(summary).toMatchObject({
      kind: "summary",
      parent_evidence_id: parent.evidence_id,
      artifact,
      summary: {
        source_provider: oversized === "provider name" ? null : parent.provider,
      },
      coverage: { status: "complete-within-view", next_offset: null },
      unknowns: expect.arrayContaining([
        expect.stringContaining("Read or export the parent Evidence"),
      ]),
    });
    expect(summary).not.toHaveProperty("item");
    expect(
      Buffer.byteLength(JSON.stringify(evidence.normalized_result)),
    ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  },
);

it("reads historical batch Evidence with the prior null-pseudocode error", async () => {
  const harness = await connect("compact");
  const savedItem = {
    address: "bodyless",
    procedure: { status: "resolved", address: "0x403000", name: "bodyless" },
    status: "error",
    error: {
      code: "capability_unavailable",
      category: "unsupported_provider",
      message:
        "The provider returned no pseudocode for this function; this item's limitations hold that observation's caveats, including any reason the provider reported.",
      retryable: false,
      remediation: {
        action:
          "Read this item's limitations for the provider's reason before retrying; another provider may decompile this entry.",
      },
      details: {
        provider_id: "fixture",
        operation: "procedure_pseudo_code",
        reason: "provider returned null pseudocode",
      },
    },
    limitations: [NO_BODY_REASON],
  } as const;
  const historical = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "batch_decompile",
      parameters: { addresses: ["bodyless"] },
      result: {
        items: [savedItem],
        total: 1,
        succeeded: 0,
        failed: 1,
      },
      confidence: "derived",
    },
  );
  const result = await harness.call("inspect_analysis_view", {
    source: { kind: "inline", evidence: historical },
    view: {
      kind: "batch-decompile",
      collection: "items",
      where: { statuses: ["error"] },
    },
  });
  expect(viewOf(result.evidence).items).toEqual([{ index: 0, ...savedItem }]);
});

it("keeps the caller's own source when a page cannot fit, without retaining its parent", async () => {
  const budget = 64 * 1024;
  const body = `int f(void) { /*${"x".repeat(budget * 2)}*/ }`;
  const row = {
    procedure: { status: "resolved", address: "0x1", name: null },
    status: "ok",
    pseudocode: body,
  };
  const parent = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "batch_decompile",
      parameters: {},
      result: {
        items: [
          { address: "a", ...row },
          { address: "b", ...row },
        ],
        total: 2,
        succeeded: 2,
        failed: 0,
      },
      predicateType: "rea.analysis",
      confidence: "derived",
      authority: "shipped-artifact",
    },
  );
  const root = await createTestTempDirectory("rea-batch-decompile-source-");
  const path = join(root, "batch.json");
  await writeFile(path, JSON.stringify(parent));
  const session = createTestBinarySession(() => {
    throw new Error("Retained batch views must not open a provider");
  });
  const { client, close } = await createApplicationMcpHarness({
    session,
    clientIdentity: { name: "batch-decompile-source", version: "1.0.0" },
    schemaValidator: schemaValidation,
    serverOptions: { delivery: createToolResultDelivery(budget) },
  });
  onTestFinished(close);
  const inspect = (source: unknown, selected: Record<string, unknown>) =>
    client.callTool({
      name: "inspect_analysis_view",
      arguments: { source, view: { kind: "batch-decompile", ...selected } },
    });
  const continuationOf = (result: Parameters<typeof parseMcpToolError>[0]) =>
    z
      .object({ details: z.object({ reported_limits: jsonObjectSchema }) })
      .parse(parseMcpToolError(result).error).details.reported_limits
      .continuation;
  const withBodies = { collection: "items", include_pseudocode: true };

  const file = { kind: "evidence-file", path };
  expect(continuationOf(await inspect(file, withBodies))).toMatchObject({
    arguments: { source: file, view: { limit: 1 } },
  });
  const oneRow = continuationOf(
    await inspect(file, { ...withBodies, limit: 1 }),
  );
  expect(oneRow).toMatchObject({
    arguments: {
      source: file,
      view: { collection: "pseudocode", index: 0 },
    },
  });
  const followed = await client.callTool(
    z.object({ name: z.string(), arguments: jsonObjectSchema }).parse(oneRow),
  );
  expect(followed.isError, JSON.stringify(followed)).not.toBe(true);
  expect(session.hasEvidence(parent.evidence_id)).toBe(false);

  const inline = { kind: "inline", evidence: parent };
  const overflowed = await inspect(inline, withBodies);
  expect(parseMcpToolError(overflowed).error.code).toBe("resource_constraint");
  const paging = z
    .object({
      name: z.literal("inspect_analysis_view"),
      arguments: z.object({
        source: z.object({
          kind: z.literal("retained-evidence"),
          evidence_id: z.string(),
        }),
        view: z.object({
          kind: z.literal("evidence-json"),
          offset: z.literal(0),
        }),
        retain_page: z.literal(false),
      }),
    })
    .parse(continuationOf(overflowed));
  const viewId = paging.arguments.source.evidence_id;
  const recorded = parseEvidence(session.evidenceById(viewId));
  expect(viewOf(recorded)).toMatchObject({
    kind: "batch-decompile",
    parent_evidence_id: parent.evidence_id,
  });
  const first = await client.callTool({
    ...paging,
    arguments: {
      ...paging.arguments,
      view: { ...paging.arguments.view, limit: 4096 },
    },
  });
  expect(first.isError, JSON.stringify(first.content).slice(0, 1000)).not.toBe(
    true,
  );
  const page = parseEvidence(first.structuredContent);
  const json = analysisViewResultSchema.parse(page.normalized_result);
  if (json.kind !== "evidence-json") throw new Error("Expected a JSON page");
  expect(json.parent_evidence_id).toBe(viewId);
  expect(json.text.length).toBeGreaterThan(0);
  expect(json.text).toBe(JSON.stringify(recorded).slice(0, json.text.length));
  expect(session.hasEvidence(page.evidence_id)).toBe(false);

  expect(session.hasEvidence(parent.evidence_id)).toBe(false);

  const unretained = createServer(
    {
      kind: "fixed",
      analysis: {
        execute: () => {
          throw new Error("Retained batch views must not call a provider");
        },
      },
    },
    { delivery: createToolResultDelivery(budget) },
  );
  const fixedClient = new Client(
    {
      name: "batch-unretained",
      version: "1.0.0",
    },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  onTestFinished(async () => {
    await fixedClient.close();
    await unretained.close();
  });
  await unretained.connect(serverTransport);
  await fixedClient.connect(clientTransport);
  const inlineWithoutRetention = await fixedClient.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: inline,
      view: { kind: "batch-decompile", ...withBodies },
    },
  });
  expect(parseMcpToolError(inlineWithoutRetention).error.code).toBe(
    "resource_constraint",
  );
  expect(continuationOf(inlineWithoutRetention)).toBeUndefined();

  const noRecorder = continuationOf(
    await fixedClient.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: file,
        view: { kind: "batch-decompile", ...withBodies },
      },
    }),
  );
  expect(noRecorder).toMatchObject({
    arguments: { source: file, view: { limit: 1 } },
  });
  const followedUnretained = await fixedClient.callTool(
    z
      .object({ name: z.string(), arguments: jsonObjectSchema })
      .parse(
        continuationOf(
          await fixedClient.callTool(
            z
              .object({ name: z.string(), arguments: jsonObjectSchema })
              .parse(noRecorder),
          ),
        ),
      ),
  );
  expect(
    followedUnretained.isError,
    JSON.stringify(followedUnretained),
  ).not.toBe(true);
});

it("delivers no summary without retention, on a ledger failure or after cancellation", async () => {
  onTestFinished(closeEnhancedToolResources);
  let calls = 0;
  const unretained = await connectFixedAnalysis({
    execute: () => {
      calls++;
      throw new Error("Selected delivery must fail before analysis");
    },
  });
  expect(
    parseMcpToolError(
      await unretained.callTool({
        name: "batch_decompile",
        arguments: { addresses: ["0x1"], detail: "summary" },
      }),
    ).error,
  ).toMatchObject({ code: "capability_unavailable" });
  expect(calls).toBe(0);

  const ledger = await connect("compact");
  vi.spyOn(ledger.session, "recordEvidence").mockReturnValue(
    err(new AnalysisOutputError("record_evidence", "ledger refused the batch")),
  );
  const refused = await ledger.reply("batch_decompile", {
    addresses: ["main"],
    detail: "summary",
  });
  expect(parseMcpToolError(refused).error.code).toBe("unreadable_output");

  const cancelled = await connect("compact", {
    execute: (operation, input) =>
      Promise.resolve(
        operation === "procedure_pseudo_code"
          ? err(GhidraSessionError.create("cancelled", "Decompile cancelled"))
          : ok(ghidraFixtureResult(operation, input)),
      ),
  });
  const stopped = await cancelled.reply("batch_decompile", {
    addresses: ["main"],
    detail: "summary",
  });
  expect(parseMcpToolError(stopped).error.code).toBe("cancelled");
  const records = await cancelled.reply("get_evidence_bundle", {
    detail: "summary",
    filters: { operation: "batch_decompile" },
  });
  expect(records.structuredContent).toMatchObject({ result: { records: [] } });
});

it("binds views to their parent and each page to its own collection", async () => {
  const harness = await connect("compact");
  const summary = viewOf(
    (
      await harness.call("batch_decompile", {
        addresses: ["main"],
        detail: "summary",
      })
    ).evidence,
  );
  expect(summary.summary).toMatchObject({
    batch: { total: 1, succeeded: 1, failed: 0, remaining: 0 },
    procedures: { distinct_resolved: 1, unknown_identity: 0 },
  });
  expect(
    await view(harness, z.string().parse(summary.parent_evidence_id), {
      collection: "items",
      where: { statuses: ["error"] },
    }),
  ).toMatchObject({
    items: [],
    coverage: { status: "empty", exhausted: true },
  });

  const parent = (
    await harness.call("batch_decompile", { addresses: ["main"] })
  ).evidence.evidence_id;
  const items = await view(harness, parent, { collection: "items" });
  const body = await view(harness, parent, {
    collection: "pseudocode",
    index: 0,
  });
  expect(analysisViewResultSchema.safeParse(items).success).toBe(true);
  expect(analysisViewResultSchema.safeParse(body).success).toBe(true);
  expect(
    analysisViewResultSchema.safeParse({ ...items, view: body.view }).success,
  ).toBe(false);
  const { item: _item, ...withoutItem } = body;
  expect(
    analysisViewResultSchema.safeParse({ ...withoutItem, items: items.items })
      .success,
  ).toBe(false);

  const inspect = async (source: unknown, selected: unknown) =>
    harness.reply("inspect_analysis_view", { source, view: selected });
  expect(
    parseMcpToolError(
      await inspect(retained(parent), { kind: "native-inventory" }),
    ).error,
  ).toMatchObject(invalidIssue("batch_decompile Evidence supports"));
  const inventory = (await harness.call("list_procedures", {})).evidence;
  expect(
    parseMcpToolError(
      await inspect(retained(inventory.evidence_id), {
        kind: "batch-decompile",
        collection: "items",
      }),
    ).error.code,
  ).toBe("invalid_request");

  const inline = (
    predicateType: string,
    result: Evidence["normalized_result"],
  ) =>
    inspect(
      {
        kind: "inline",
        evidence: createEvidence(
          unknownTarget("not-observed"),
          { id: "fixture", name: "Fixture", version: "1" },
          {
            operation: "batch_decompile",
            parameters: {},
            result,
            predicateType,
            confidence: "derived",
            authority: "shipped-artifact",
          },
        ),
      },
      { kind: "batch-decompile", collection: "items" },
    );
  const valid = {
    items: [
      {
        address: "main",
        procedure: { status: "resolved", address: "0x1", name: null },
        status: "ok",
        pseudocode: "x",
      },
    ],
    total: 1,
    succeeded: 1,
    failed: 0,
  };
  const accepted = await inline("rea.analysis", valid);
  expect(viewOf(parseEvidence(accepted.structuredContent))).toMatchObject({
    artifact: null,
    decompiling_provider: null,
    source_analysis_profile_digest: null,
    batch: { total: 1, succeeded: 1, failed: 0, remaining: null },
    unknowns: expect.arrayContaining([
      "Older batch Evidence does not record how many requested addresses remained; total is the stored count.",
    ]),
  });
  const historicalEmpty = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "batch_decompile",
      parameters: {},
      result: { items: [], total: 0, succeeded: 0, failed: 0, remaining: 0 },
      predicateType: "rea.analysis",
      confidence: "derived",
      authority: "shipped-artifact",
    },
  );
  const emptySummary = await inspect(
    { kind: "inline", evidence: historicalEmpty },
    { kind: "summary" },
  );
  expect(viewOf(parseEvidence(emptySummary.structuredContent))).toMatchObject({
    summary: {
      batch: { total: 0, succeeded: 0, failed: 0, remaining: 0 },
      procedures: { distinct_resolved: 0, unknown_identity: 0 },
      pseudocode: { code_units: 0, largest: null },
    },
  });
  const partialItems = await inline("rea.analysis", {
    ...valid,
    total: 3,
    remaining: 2,
  });
  expect(viewOf(parseEvidence(partialItems.structuredContent))).toMatchObject({
    batch: { total: 3, succeeded: 1, failed: 0, remaining: 2 },
    unknowns: expect.arrayContaining([
      "2 of 3 requested addresses have no retained item result because the batch stopped; this Evidence covers only the 1 retained items.",
    ]),
  });
  const emptyItems = await inline("rea.analysis", {
    items: [],
    total: 0,
    succeeded: 0,
    failed: 0,
  });
  expect(viewOf(parseEvidence(emptyItems.structuredContent))).toMatchObject({
    items: [],
    coverage: { status: "empty", exhausted: true },
  });
  for (const rejected of [
    await inline("rea.other", valid),
    await inline("rea.analysis", {
      ...valid,
      items: [{ address: "main", status: "ok" }],
    }),
  ])
    expect(parseMcpToolError(rejected).error.code).toBe("invalid_request");
});

const connectBatchFailures = () => {
  const sharedDiagnostics = {
    diagnostic_scope: "request",
    target_path: "/fixtures/program",
    runtime_root: "/tmp/ghidra-runtime",
    socket_root: "/tmp/ghidra-sockets",
    endpoint_path: "/tmp/ghidra-sockets/bridge.sock",
    padding: "d".repeat(1200),
  };
  const ambiguous = (
    selector: string,
    candidates: readonly string[],
    diagnostics: Record<string, string>,
  ) =>
    GhidraSessionError.create(
      "remote",
      `Ghidra procedure name is ambiguous: ${selector}`,
      diagnostics,
      {
        remoteCode: "procedure_ambiguous",
        cause: new GhidraRemoteError(
          "procedure_ambiguous",
          `Ghidra procedure name is ambiguous: ${selector}`,
          candidates,
        ),
      },
    );

  return connect("compact", {
    execute: (operation, input) => {
      if (operation === "procedure_address") {
        const selector = String(input.procedure);
        if (selector === "main") return Promise.resolve(ok("0x401000"));
        if (selector === "dup")
          return Promise.resolve(
            err(ambiguous("dup", ["0x401000", "0x402000"], sharedDiagnostics)),
          );
        if (selector === "lookup_only_fail")
          return Promise.resolve(
            err(
              GhidraSessionError.create(
                "remote",
                "no function: lookup_only_fail",
                sharedDiagnostics,
                { remoteCode: "procedure_not_found" },
              ),
            ),
          );
        if (selector === "same_text_distinct")
          return Promise.resolve(
            err(
              ambiguous(
                "same_text_distinct",
                ["0x403000", "0x404000"],
                sharedDiagnostics,
              ),
            ),
          );
      }
      if (operation === "address_name")
        return Promise.resolve(ok(LABELS[String(input.address)] ?? null));
      if (operation === "procedure_pseudo_code") {
        const selector = String(input.procedure);
        if (selector === "0x401000")
          return Promise.resolve(ok({ value: MAIN_BODY, limitations: [] }));
        if (selector === "lookup_only_fail")
          return Promise.resolve(
            ok({
              value: "int lookup_only_fail(void) { return 7; }",
              limitations: [],
            }),
          );
        if (selector === "dup")
          return Promise.resolve(
            err(ambiguous("dup", ["0x401000", "0x402000"], sharedDiagnostics)),
          );
        if (selector === "same_text_distinct")
          return Promise.resolve(
            err(
              ambiguous("same_text_distinct", ["0x403000", "0x405000"], {
                ...sharedDiagnostics,
                failure_output: "extra decompile log",
              }),
            ),
          );
      }
      return Promise.resolve(ok(ghidraFixtureResult(operation, input)));
    },
  });
};

it("projects compact batch failure diagnostics through MCP without losing observations or parent fidelity", async () => {
  const harness = await connectBatchFailures();
  const selectors = [
    "dup",
    "lookup_only_fail",
    "same_text_distinct",
    "main",
    "dup",
  ];
  const summary = viewOf(
    (
      await harness.call("batch_decompile", {
        addresses: selectors,
        detail: "summary",
      })
    ).evidence,
  );
  const parentId = z.string().parse(summary.parent_evidence_id);
  const parentBefore = structuredClone(harness.session.evidenceById(parentId));

  const complete = await view(harness, parentId, { collection: "items" });
  const compact = await view(harness, parentId, {
    collection: "items",
    error_detail: "compact",
  });
  const explicitComplete = await view(harness, parentId, {
    collection: "items",
    where: { indices: [0] },
    error_detail: "complete",
  });

  expect(Buffer.byteLength(JSON.stringify(compact.items))).toBeLessThan(
    Buffer.byteLength(JSON.stringify(complete.items)),
  );
  expect(compact.items).toMatchObject([
    {
      index: 0,
      address: "dup",
      procedure: {
        status: "unknown",
        error: {
          projection: "matches-item-error-except-operation",
          code: "invalid_request",
          category: "invalid_input",
          operation: "procedure_address",
          complete_error_in_parent: true,
        },
      },
      status: "error",
      error: {
        projection: "compact",
        code: "invalid_request",
        details: {
          operation: "procedure_pseudo_code",
          refusal: {
            kind: "ambiguous_selector",
            candidates: ["0x401000", "0x402000"],
          },
        },
        omitted_detail_keys: ["diagnostics"],
        complete_error_in_parent: true,
      },
    },
    {
      index: 1,
      address: "lookup_only_fail",
      procedure: {
        status: "unknown",
        error: {
          projection: "compact",
          details: { operation: "procedure_address" },
          omitted_detail_keys: ["diagnostics"],
        },
      },
      status: "ok",
    },
    {
      index: 2,
      address: "same_text_distinct",
      procedure: {
        status: "unknown",
        error: {
          projection: "compact",
          details: {
            operation: "procedure_address",
            refusal: { candidates: ["0x403000", "0x404000"] },
          },
          omitted_detail_keys: ["diagnostics"],
        },
      },
      status: "error",
      error: {
        projection: "compact",
        details: {
          operation: "procedure_pseudo_code",
          refusal: { candidates: ["0x403000", "0x405000"] },
        },
        omitted_detail_keys: ["diagnostics"],
      },
    },
    {
      index: 3,
      address: "main",
      procedure: { status: "resolved", address: "0x401000", name: "main" },
      status: "ok",
    },
    {
      index: 4,
      address: "dup",
      procedure: {
        status: "unknown",
        error: {
          projection: "matches-item-error-except-operation",
          operation: "procedure_address",
        },
      },
      status: "error",
      error: { projection: "compact" },
    },
  ]);

  expect(explicitComplete.items).toMatchObject([
    {
      index: 0,
      address: "dup",
      procedure: {
        status: "unknown",
        error: {
          details: {
            operation: "procedure_address",
            diagnostics: expect.objectContaining({ padding: "d".repeat(1200) }),
          },
        },
      },
      status: "error",
      error: {
        details: {
          operation: "procedure_pseudo_code",
          diagnostics: expect.objectContaining({ padding: "d".repeat(1200) }),
        },
      },
    },
  ]);
  expect(harness.session.evidenceById(parentId)).toEqual(parentBefore);
});

it("does not offer compact diagnostics when both retained errors would grow", async () => {
  const budget = 128 * 1024;
  const errorFor = (operation: string) => ({
    code: "invalid_request",
    category: "invalid_input",
    message: "Ambiguous selector",
    retryable: false,
    retry_class: "change_first",
    remediation: { action: "Choose a single candidate." },
    details: {
      operation,
      reason: "ambiguous ".repeat(budget / 16),
      candidates: [operation],
    },
  });
  const parent = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "batch_decompile",
      parameters: { addresses: ["dup"] },
      result: {
        items: [
          {
            address: "dup",
            status: "error",
            error: errorFor("procedure_pseudo_code"),
            procedure: {
              status: "unknown",
              error: errorFor("procedure_address"),
            },
          },
        ],
        total: 1,
        succeeded: 0,
        failed: 1,
        remaining: 0,
      },
      confidence: "derived",
      authority: "shipped-artifact",
    },
  );
  const session = createTestBinarySession(() => {
    throw new Error("Saved views require no provider");
  });
  expect(session.recordEvidence(parent).ok).toBe(true);
  const { client, close } = await createApplicationMcpHarness({
    session,
    serverOptions: { delivery: createToolResultDelivery(budget) },
  });
  onTestFinished(close);
  const reply = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: retained(parent.evidence_id),
      view: { kind: "batch-decompile", collection: "items", limit: 1 },
    },
  });
  const { error } = parseMcpToolError(reply);
  expect(error.code).toBe("resource_constraint");
  const limits = z
    .object({ details: z.object({ reported_limits: jsonObjectSchema }) })
    .parse(error).details.reported_limits;
  const continuation = z
    .object({
      name: z.literal("inspect_analysis_view"),
      arguments: jsonObjectSchema,
    })
    .parse(limits.continuation);
  expect(continuation.arguments).toMatchObject({
    view: { kind: "evidence-json", offset: 0 },
    retain_page: false,
  });
  const resumed = await client.callTool(continuation);
  expect(
    resumed.isError,
    JSON.stringify(resumed.content).slice(0, 400),
  ).not.toBe(true);
  const page = analysisViewResultSchema.parse(
    parseEvidence(resumed.structuredContent).normalized_result,
  );
  if (page.kind !== "evidence-json")
    throw new Error("Expected an Evidence JSON page");
  const recorded = parseEvidence(session.evidenceById(page.parent_evidence_id));
  expect(viewOf(recorded)).toMatchObject({
    parent_evidence_id: parent.evidence_id,
    items: [{ index: 0, status: "error" }],
  });
  expect(page.text.length).toBeGreaterThan(0);
  expect(page.text).toBe(JSON.stringify(recorded).slice(0, page.text.length));
  expect(session.evidenceById(parent.evidence_id)).toEqual(parent);
});

it("recovers an oversized single failed batch row by offering compact error_detail", async () => {
  const budget = 64 * 1024;
  const hugeDiagnostics = {
    diagnostic_scope: "request",
    padding: "d".repeat(budget),
  };
  const harness = await connect("compact", {
    budget,
    execute: (operation, input) => {
      if (
        operation === "procedure_address" ||
        operation === "procedure_pseudo_code"
      )
        return Promise.resolve(
          err(
            GhidraSessionError.create(
              "remote",
              "Ghidra procedure name is ambiguous: dup",
              hugeDiagnostics,
              {
                remoteCode: "procedure_ambiguous",
                cause: new GhidraRemoteError(
                  "procedure_ambiguous",
                  "Ghidra procedure name is ambiguous: dup",
                  ["0x401000", "0x402000"],
                ),
              },
            ),
          ),
        );
      return Promise.resolve(ok(ghidraFixtureResult(operation, input)));
    },
  });
  const summary = viewOf(
    (
      await harness.call("batch_decompile", {
        addresses: ["dup"],
        detail: "summary",
      })
    ).evidence,
  );
  const parentId = z.string().parse(summary.parent_evidence_id);
  const overflow = parseMcpToolError(
    await harness.reply("inspect_analysis_view", {
      source: retained(parentId),
      view: { kind: "batch-decompile", collection: "items", limit: 1 },
    }),
  ).error;
  expect(overflow.code).toBe("resource_constraint");
  const continuation = z
    .object({
      details: z.object({
        reported_limits: z.object({
          continuation: z.object({
            name: z.literal("inspect_analysis_view"),
            arguments: inspectAnalysisViewContract.inputSchema,
          }),
        }),
      }),
    })
    .parse(overflow).details.reported_limits.continuation;
  expect(continuation.arguments.view).toMatchObject({
    kind: "batch-decompile",
    collection: "items",
    limit: 1,
    error_detail: "compact",
  });
  const recovered = await harness.call(
    continuation.name,
    continuation.arguments,
  );
  expect(viewOf(recovered.evidence).items).toMatchObject([
    {
      index: 0,
      address: "dup",
      procedure: {
        status: "unknown",
        error: {
          projection: "matches-item-error-except-operation",
          operation: "procedure_address",
        },
      },
      status: "error",
      error: {
        projection: "compact",
        omitted_detail_keys: ["diagnostics"],
      },
    },
  ]);
});

it("preserves compact error_detail when paging an oversized body with oversized lookup diagnostics", async () => {
  const budget = 64 * 1024;
  const hugeDiagnostics = {
    diagnostic_scope: "request",
    padding: "d".repeat(budget),
  };
  const largeBody = `int fallback(void) { /*${"x".repeat(budget * 2)}*/ }`;
  const harness = await connect("compact", {
    budget,
    execute: (operation, input) => {
      if (operation === "procedure_address")
        return Promise.resolve(
          err(
            GhidraSessionError.create(
              "remote",
              "no function: fallback",
              hugeDiagnostics,
              { remoteCode: "procedure_not_found" },
            ),
          ),
        );
      if (operation === "procedure_pseudo_code")
        return Promise.resolve(ok({ value: largeBody, limitations: [] }));
      return Promise.resolve(ok(ghidraFixtureResult(operation, input)));
    },
  });
  const summary = viewOf(
    (
      await harness.call("batch_decompile", {
        addresses: ["fallback"],
        detail: "summary",
      })
    ).evidence,
  );
  const parentId = z.string().parse(summary.parent_evidence_id);
  const overflow = parseMcpToolError(
    await harness.reply("inspect_analysis_view", {
      source: retained(parentId),
      view: {
        kind: "batch-decompile",
        collection: "items",
        include_pseudocode: true,
        error_detail: "compact",
      },
    }),
  ).error;
  expect(overflow.code).toBe("resource_constraint");
  const continuation = z
    .object({
      details: z.object({
        reported_limits: z.object({
          continuation: z.object({
            name: z.literal("inspect_analysis_view"),
            arguments: inspectAnalysisViewContract.inputSchema,
          }),
        }),
      }),
    })
    .parse(overflow).details.reported_limits.continuation;
  expect(continuation.arguments.view).toMatchObject({
    kind: "batch-decompile",
    collection: "pseudocode",
    index: 0,
    error_detail: "compact",
  });
  const recovered = await harness.call(
    continuation.name,
    continuation.arguments,
  );
  expect(viewOf(recovered.evidence).item).toMatchObject({
    index: 0,
    address: "fallback",
    procedure: {
      status: "unknown",
      error: {
        projection: "compact",
        details: { operation: "procedure_address" },
        omitted_detail_keys: ["diagnostics"],
        complete_error_in_parent: true,
      },
    },
    pseudocode_code_units: largeBody.length,
  });
});

it.each([
  { bytes: 3_000_000, lengths: [1, 1, 1] },
  { bytes: 400_000, lengths: [2, 1] },
])(
  "continues retained batch pages with $bytes bytes per body",
  async ({ bytes, lengths }) => {
    const items = ["a", "b", "c"].map((address, index) => ({
      address,
      procedure: {
        status: "resolved",
        address: "0x" + String(index + 1),
        name: null,
      },
      status: "ok",
      pseudocode: "/*" + address.repeat(bytes) + "*/",
    }));
    const parent = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "batch_decompile",
        parameters: {},
        result: { items, total: 3, succeeded: 3, failed: 0, remaining: 0 },
        predicateType: "rea.analysis",
        confidence: "derived",
        authority: "shipped-artifact",
      },
    );
    const session = createTestBinarySession(() => {
      throw new Error("Retained views must not call a provider");
    });
    expect(session.recordEvidence(parent).ok).toBe(true);
    const { client, close } = await createApplicationMcpHarness({ session });
    onTestFinished(close);
    let offset = 0;
    for (const length of lengths) {
      const reply = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: retained(parent.evidence_id),
          view: {
            kind: "batch-decompile",
            collection: "items",
            include_pseudocode: true,
            limit: 3,
            offset,
          },
        },
      });
      expect(reply.isError).not.toBe(true);
      const page = z
        .object({
          items: z.array(
            z.object({ index: z.number(), pseudocode: z.string() }),
          ),
          coverage: z.object({
            total: z.number(),
            next_offset: z.number().nullable(),
          }),
        })
        .parse(parseEvidence(reply.structuredContent).normalized_result);
      expect(page.items).toHaveLength(length);
      for (const [i, row] of page.items.entries())
        expect(row).toMatchObject({
          index: offset + i,
          pseudocode: items[offset + i]!.pseudocode,
        });
      const next = offset + length;
      expect(page.coverage).toMatchObject({
        total: 3,
        next_offset: next < 3 ? next : null,
      });
      offset = page.coverage.next_offset ?? next;
    }
  },
);

it("visits only selected indices while continuing byte-limited batch pages", async () => {
  const reads: number[][] = [];
  const select = byteBoundedRows.selectViewPageWithSingleRowFallback;
  const observeSelection: typeof select = (rows, ...args) => {
    const visited: number[] = [];
    reads.push(visited);
    const observed = new Proxy(rows, {
      get(target, property, receiver) {
        if (typeof property === "string" && /^(?:0|[1-9]\d*)$/u.test(property))
          visited.push(Number(property));
        return Reflect.get(target, property, receiver);
      },
    });
    return select(observed, ...args);
  };
  const spy = vi
    .spyOn(byteBoundedRows, "selectViewPageWithSingleRowFallback")
    .mockImplementation(observeSelection);
  onTestFinished(() => spy.mockRestore());
  const items = Array.from({ length: 100 }, (_, index) => ({
    address: `item-${index}`,
    procedure: {
      status: "resolved",
      address: `0x${(index + 1).toString(16)}`,
      name: null,
    },
    status: "ok",
    pseudocode:
      index === 0 || index === 99
        ? `/* ${index}: ${"x".repeat(700_000)} */`
        : "return 0;",
  }));
  const parent = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "batch_decompile",
      parameters: {},
      result: { items, total: 100, succeeded: 100, failed: 0, remaining: 0 },
      predicateType: "rea.analysis",
      confidence: "derived",
      authority: "shipped-artifact",
    },
  );
  const session = createTestBinarySession(() => {
    throw new Error("Retained views must not call a provider");
  });
  expect(session.recordEvidence(parent).ok).toBe(true);
  const { client, close } = await createApplicationMcpHarness({ session });
  onTestFinished(close);
  for (const [offset, index] of [0, 99].entries()) {
    const reply = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: retained(parent.evidence_id),
        view: {
          kind: "batch-decompile",
          collection: "items",
          include_pseudocode: true,
          where: { indices: [99, 0, 99] },
          limit: 2,
          offset,
        },
      },
    });
    expect(reply.isError).not.toBe(true);
    const page = z
      .object({
        items: z.array(z.object({ index: z.number(), pseudocode: z.string() })),
        coverage: z.object({
          total: z.number(),
          next_offset: z.number().nullable(),
        }),
      })
      .parse(parseEvidence(reply.structuredContent).normalized_result);
    expect(page.items).toEqual([
      { index, pseudocode: items[index]!.pseudocode },
    ]);
    expect(page.coverage).toEqual({
      total: 2,
      next_offset: offset === 0 ? 1 : null,
    });
  }
  expect(reads).toEqual([
    [0, 99],
    [0, 99],
  ]);
});
