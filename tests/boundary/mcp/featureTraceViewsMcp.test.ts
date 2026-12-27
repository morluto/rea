import { buildFeatureTraceReport } from "../../fixtures/featureTraceReport.js";
import { fileIdentity } from "../../fixtures/evidenceSubject.js";
import {
  canonicalInputSchema,
  canonicalOutputSchema,
} from "../../fixtures/canonicalOutputSchema.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { JAVASCRIPT_FEATURE_TRACE_EXAMPLE } from "../../../src/contracts/javascript/javascriptApplicationWorkflowExamples.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import {
  createEvidence,
  parseEvidence,
  type Evidence,
} from "../../../src/domain/evidence.js";
import { applicationFeatureTraceResultSchema } from "../../../src/domain/javascript/javascriptFeatureTraceSchemas.js";
import { jsonObjectSchema } from "../../../src/domain/jsonValue.js";
import { createServer } from "../../../src/server/createServer.js";
import { deliverApplicationExecution } from "../../../src/server/deliverApplicationExecution.js";
import { settledExecution } from "../../../src/application/ApplicationToolExecutions.js";
import * as analysisViewService from "../../../src/application/analysisView/AnalysisViewService.js";
import { traceApplicationFeatureEvidence } from "../../../src/application/javascript/JavaScriptApplicationWorkflowService.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import {
  createTestBinarySession,
  createTestProviderRouter,
} from "../../fixtures/binarySession.js";
import { BinarySession } from "../../../src/application/binary/BinarySession.js";
import { InvestigationRecords } from "../../../src/application/investigation/InvestigationRecords.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { analyzeJavaScriptApplication } from "../../support/javascriptApplicationScope.js";
import { structuredEvidence } from "../../support/mcp/toolResult.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

type Trace = z.output<typeof applicationFeatureTraceResultSchema>;
type Row = Record<string, unknown>;

const CHANNELS = ["save-0", "save-1", "save-2"];

const writeApplication = async (): Promise<string> => {
  const root = await createTestTempDirectory("rea-feature-trace-view-");
  await Promise.all([
    writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "trace-view", version: "1.0.0", main: "main.js" }),
    ),
    writeFile(
      join(root, "main.js"),
      [
        'const {app,BrowserWindow,ipcMain}=require("electron");',
        'const fs=require("fs");',
        'const audio=require("./audio.node");',
        'const crypto=require("./crypto.node");',
        ...CHANNELS.map(
          (channel) =>
            `ipcMain.handle("${channel}",async(event,value)=>{fs.writeFileSync("/tmp/${channel}",value);return fetch("https://api.example.test/${channel}");});`,
        ),
        'app.whenReady().then(()=>new BrowserWindow({webPreferences:{preload:"./preload.js"}}));',
      ].join("\n"),
    ),
    writeFile(
      join(root, "preload.js"),
      `const {contextBridge,ipcRenderer}=require("electron");
contextBridge.exposeInMainWorld("api",{${CHANNELS.map(
        (channel, index) =>
          `save${String(index)}:(value)=>ipcRenderer.invoke("${channel}",value)`,
      ).join(",")}});`,
    ),
    writeFile(join(root, "index.html"), "<!doctype html><html></html>\n"),
    writeFile(join(root, "audio.node"), Buffer.from("rea-audio-addon")),
    writeFile(join(root, "crypto.node"), Buffer.from("rea-crypto-addon")),
  ]);
  return root;
};

const connect = async (profile: "compact", maximumResponseBytes?: number) => {
  const application = await analyzeJavaScriptApplication({
    input_path: await writeApplication(),
  });
  if (!application.ok) throw application.error;
  const session = createTestBinarySession(() => {
    throw new Error("Feature trace views must not open a native provider");
  });
  const { client } = await createApplicationMcpHarness({
    session,
    clientIdentity: { name: "feature-trace-view", version: "1" },
    schemaValidator: schemaValidation,
    serverOptions: {
      environment: { ...process.env, REA_MCP_INPUT_SCHEMA_PROFILE: profile },
      ...(maximumResponseBytes === undefined
        ? {}
        : { delivery: createToolResultDelivery(maximumResponseBytes) }),
    },
  });
  expect(session.recordEvidence(application.value).ok).toBe(true);
  const inputs = {
    application: {
      kind: "retained-evidence",
      evidence_id: application.value.evidence_id,
    },
    seed: { kind: "channel", value: "save-0", match: "exact" },
    direction: "both",
  };
  const reply = async (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await reply(name, args);
    return { evidence: structuredEvidence(result), result };
  };
  return {
    client,
    session,
    application: application.value,
    inputs,
    reply,
    call,
  };
};

const traced = (evidence: Evidence): Trace =>
  applicationFeatureTraceResultSchema.parse(evidence.normalized_result);

const bytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value));

type Harness = Awaited<ReturnType<typeof connect>>;

it.each(["compact"] as const)(
  "returns selected feature-trace facts and retains the complete trace (%s)",
  async (profile) => {
    const harness = await connect(profile);
    const { client, session, inputs, call } = harness;
    const summary = await call("trace_application_feature", {
      ...inputs,
      view: { kind: "summary" },
    });
    const parentId = z
      .object({ parent_evidence_id: z.string() })
      .parse(summary.evidence.normalized_result).parent_evidence_id;
    const retained = session.evidenceById(parentId);
    const complete = await call("trace_application_feature", inputs);
    const parent = complete.evidence;
    expect(parent.evidence_id).toBe(parentId);
    expect(retained).toEqual(parent);
    const full = traced(parent);
    const graph = full.graph!;
    expect(full.paths.length).toBeGreaterThan(1);
    expect(graph.edges.length).toBeGreaterThan(graph.nodes.length);
    expect(summary.evidence.confidence).toBe(parent.confidence);
    expect(summary.evidence.normalized_result).toMatchObject({
      kind: "summary",
      parent_operation: "trace_application_feature",
      artifact: {
        path: parent.subject.local_path,
        sha256: fileIdentity(parent.subject).sha256,
      },
      summary: {
        trace_id: full.trace_id,
        source_evidence_id: full.source_evidence_id,
        seed: full.seed,
        summary: full.summary,
        trace_coverage: full.coverage,
        graph_coverage: graph.coverage,
        evidence_links: full.evidence_links,
      },
      coverage: { status: "complete-within-view", exhausted: true },
    });
    expect(bytes(summary.result)).toBeLessThan(bytes(complete.result) / 10);

    const { tools } = await client.listTools();
    const ajv = schemaValidation.assertions;
    const traceTool = tools.find(
      ({ name }) => name === "trace_application_feature",
    )!;
    const outputSchema: Record<string, unknown> = canonicalOutputSchema(
      traceTool.name,
    );
    expect(ajv.validateSchema(outputSchema)).toBe(true);
    const request = {
      kind: "feature-trace",
      collection: "paths",
      where: { end_kinds: ["endpoint"] },
      limit: 2,
    };
    for (const inputSchema of [
      traceTool.inputSchema,
      canonicalInputSchema(traceTool.name),
    ]) {
      expect(ajv.validateSchema(inputSchema)).toBe(true);
      expect(ajv.validate(inputSchema, { ...inputs, view: request })).toBe(
        true,
      );
    }
    const selected = await call("trace_application_feature", {
      ...inputs,
      view: request,
    });
    for (const evidence of [summary.evidence, selected.evidence])
      expect(ajv.validate(outputSchema, evidence)).toBe(true);
    const endpointPaths = full.paths.filter(
      ({ end_kind }) => end_kind === "endpoint",
    );
    expect(endpointPaths.length).toBeGreaterThan(2);
    expect(selected.evidence.normalized_result).toMatchObject({
      kind: "feature-trace",
      parent_evidence_id: parent.evidence_id,
      trace_id: full.trace_id,
      trace_coverage: full.coverage,
      items: endpointPaths.slice(0, 2),
      coverage: { total: endpointPaths.length, next_offset: 2 },
    });
    const mixed = {
      ...jsonObjectSchema.parse(selected.evidence.normalized_result),
      items: graph.edges.slice(0, 1),
    };
    expect(analysisViewResultSchema.safeParse(mixed).success).toBe(false);
    expect(
      ajv.validate(outputSchema, {
        ...jsonObjectSchema.parse(selected.result.structuredContent),
        normalized_result: mixed,
      }),
    ).toBe(false);
    await assertRetainedTracePages(harness, parent.evidence_id, full);
  },
);

const assertRetainedTracePages = async (
  { call, reply }: Harness,
  parentId: string,
  full: Trace,
) => {
  const graph = full.graph!;
  const source = { kind: "retained-evidence", evidence_id: parentId };
  const view = async (selection: Record<string, unknown>) => {
    const page = analysisViewResultSchema.parse(
      (await call("inspect_analysis_view", { source, view: selection }))
        .evidence.normalized_result,
    );
    if (page.kind !== "feature-trace") throw new Error("Expected trace page");
    return page;
  };
  const collect = async (selection: Record<string, unknown>) => {
    const rows: Row[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await view({
        kind: "feature-trace",
        ...selection,
        offset,
        limit: 7,
      });
      rows.push(...(page.items as Row[]));
      offset = page.coverage.next_offset;
    }
    return rows;
  };
  const ids = (rows: readonly Row[] | readonly { node_id: string }[]) =>
    rows.map(({ node_id: id }) => id);
  const seeds = new Set(ids(full.seed_matches));
  expect(await collect({ collection: "paths" })).toEqual(full.paths);
  expect(await collect({ collection: "edges" })).toEqual(graph.edges);
  expect(await collect({ collection: "seed_matches" })).toEqual(
    full.seed_matches,
  );
  expect(full.native_handoffs).toHaveLength(2);
  expect(await collect({ collection: "native_handoffs" })).toEqual(
    full.native_handoffs,
  );
  for (const [offset, handoff] of full.native_handoffs.entries())
    expect(
      await view({
        kind: "feature-trace",
        collection: "native_handoffs",
        offset,
        limit: 1,
      }),
    ).toMatchObject({
      items: [handoff],
      coverage: {
        total: 2,
        next_offset: offset === 0 ? 1 : null,
      },
    });
  const detailed = await collect({
    collection: "nodes",
    include_observations: true,
  });
  expect(ids(detailed)).toEqual(ids(graph.nodes));
  expect(detailed.map(({ observations }) => observations)).toEqual(
    graph.nodes.map(({ observations }) => observations),
  );
  expect(ids(detailed.filter(({ seed }) => seed === true))).toEqual(
    ids(graph.nodes.filter(({ node_id: id }) => seeds.has(id))),
  );
  const compact = await view({ kind: "feature-trace", collection: "nodes" });
  expect(compact.items[0]).not.toHaveProperty("observations");
  expect(compact.items[0]).toMatchObject({
    node_id: graph.nodes[0]!.node_id,
    observation_count: graph.nodes[0]!.observations.length,
  });

  const seed = full.seed_matches[0]!.node_id;
  expect(
    await collect({ collection: "edges", where: { node_ids: [seed] } }),
  ).toEqual(
    graph.edges.filter(
      (edge) => edge.source_node_id === seed || edge.target_node_id === seed,
    ),
  );
  expect(
    await collect({ collection: "paths", where: { node_ids: [seed] } }),
  ).toEqual(full.paths.filter(({ node_ids: path }) => path.includes(seed)));
  expect(
    ids(
      await collect({ collection: "nodes", where: { kinds: ["ipc-channel"] } }),
    ),
  ).toEqual(ids(graph.nodes.filter(({ kind }) => kind === "ipc-channel")));
  expect(
    await collect({ collection: "edges", where: { relations: ["handles"] } }),
  ).toEqual(graph.edges.filter(({ relation }) => relation === "handles"));
  for (const selection of [
    { collection: "paths", where: { node_ids: [] } },
    { collection: "paths", where: { end_kinds: [] } },
    { collection: "nodes", where: { kinds: [] } },
    { collection: "edges", where: { relations: [] } },
    { collection: "paths", offset: full.paths.length },
  ])
    expect(await view({ kind: "feature-trace", ...selection })).toMatchObject({
      items: [],
      coverage: { status: "empty", exhausted: true },
      trace_coverage: full.coverage,
    });

  for (const selection of [
    { kind: "page", collection: "modules", offset: 0, limit: 1 },
    {
      kind: "feature-trace",
      collection: "nodes",
      where: { kinds: ["not-a-kind"] },
    },
    { kind: "feature-trace", collection: "graph" },
  ])
    expect(
      parseMcpToolError(
        await reply("inspect_analysis_view", { source, view: selection }),
      ),
    ).toMatchObject({ error: { code: "invalid_request" } });
};

it("keeps a no-match trace's discovery and empty collections explicit", async () => {
  const { inputs, call } = await connect("compact");
  const missing = {
    ...inputs,
    seed: { kind: "string", value: "absent-literal", match: "exact" },
  };
  const summary = await call("trace_application_feature", {
    ...missing,
    view: { kind: "summary" },
  });
  expect(summary.evidence.normalized_result).toMatchObject({
    summary: {
      summary: { matched_seeds: 0, traced_nodes: 0 },
      trace_coverage: { status: "no-match" },
      graph_coverage: null,
      semantic_discovery: { total: 0, next_offset: null },
    },
  });
  const nodes = await call("trace_application_feature", {
    ...missing,
    view: { kind: "feature-trace", collection: "nodes" },
  });
  expect(nodes.evidence.normalized_result).toMatchObject({
    items: [],
    graph_coverage: null,
    coverage: { status: "empty", total: 0, exhausted: true },
  });
});

it("refuses a selected view before tracing when the server retains no Evidence", async () => {
  const session = createTestBinarySession(() => {
    throw new Error("No deep provider");
  });
  const server = createServer({ kind: "fixed", analysis: session });
  const client = await linkFixtureClient(server, {
    name: "feature-trace-fixed",
    version: "1",
  });
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  const refused = await client.callTool({
    name: "trace_application_feature",
    arguments: {
      ...JAVASCRIPT_FEATURE_TRACE_EXAMPLE,
      view: { kind: "summary" },
    },
  });
  expect(parseMcpToolError(refused)).toMatchObject({
    error: {
      code: "capability_unavailable",
      message: expect.stringContaining("does not retain Evidence"),
    },
  });
  const complete = await client.callTool({
    name: "trace_application_feature",
    arguments: JAVASCRIPT_FEATURE_TRACE_EXAMPLE,
  });
  expect(complete.isError, JSON.stringify(complete)).not.toBe(true);
  expect(
    traced(parseEvidence(complete.structuredContent)).summary,
  ).toMatchObject({ matched_seeds: 1 });
});

it("recovers an oversized completed trace through its retained paths page", async () => {
  const budget = 64 * 1024;
  const { session, inputs, call, reply } = await connect("compact", budget);
  const failed = await reply("trace_application_feature", inputs);
  const error = parseMcpToolError(failed).error;
  expect(error.code).toBe("resource_constraint");
  expect(error.remediation?.action).toContain("inspect_analysis_view");
  const limits = z
    .object({ details: z.object({ reported_limits: jsonObjectSchema }) })
    .parse(error).details.reported_limits;
  const reference = z
    .object({ kind: z.literal("retained-evidence"), evidence_id: z.string() })
    .parse(limits.evidence_reference);
  const parent = parseEvidence(session.evidenceById(reference.evidence_id));
  const full = traced(parent);
  expect(bytes(parent)).toBeGreaterThan(budget);
  const continuation = z
    .object({
      name: z.literal("inspect_analysis_view"),
      arguments: toolContract("inspect_analysis_view").inputSchema,
    })
    .parse(limits.continuation);
  expect(continuation.arguments).toEqual({
    source: reference,
    view: {
      kind: "feature-trace",
      collection: "paths",
      where: {},
      offset: 0,
      limit: 64,
    },
  });
  const first = await call(continuation.name, continuation.arguments);
  expect(first.evidence.normalized_result).toMatchObject({
    kind: "feature-trace",
    parent_evidence_id: parent.evidence_id,
    trace_id: full.trace_id,
    summary: full.summary,
    items: full.paths,
    coverage: { total: full.paths.length, exhausted: true },
  });
  expect(bytes(first.result)).toBeLessThan(budget);
  const summary = await call("trace_application_feature", {
    ...inputs,
    view: { kind: "summary" },
  });
  expect(summary.evidence.normalized_result).toMatchObject({
    parent_evidence_id: parent.evidence_id,
  });
});

it("recovers the complete trace when the investigation cannot retain the selected view", async () => {
  const control = await connect("compact");
  const { evidence: parent } = await control.call(
    "trace_application_feature",
    control.inputs,
  );
  const maximum =
    control.session.investigationStatistics().retained_representation_bytes;
  const records = new InvestigationRecords({
    maximumRepresentationBytes: maximum,
  });
  const session = new BinarySession(
    createTestProviderRouter(() => {
      throw new Error("Feature trace views must not open a native provider");
    }),
    records,
  );
  const { client } = await createApplicationMcpHarness({ session });
  expect(session.recordEvidence(control.application).ok).toBe(true);
  expect(records.statistics().retainedRepresentationBytes).toBeLessThan(
    maximum,
  );

  const refused = await client.callTool({
    name: "trace_application_feature",
    arguments: { ...control.inputs, view: { kind: "summary" } },
  });
  const retained = parseEvidence(session.evidenceById(parent.evidence_id));
  const atCapacity = session.investigationStatistics();
  expect(atCapacity).toEqual({
    ...control.session.investigationStatistics(),
    maximum_representation_bytes: maximum,
  });
  const { error } = parseMcpToolError(refused);
  expect(error.code).toBe("resource_constraint");
  expect(error.remediation.action).toContain("inspect_analysis_view");
  const reference = {
    kind: "retained-evidence",
    evidence_id: parent.evidence_id,
  };
  expect(error.details).toMatchObject({
    evidence_reference: reference,
    partial_observation: {
      kind: "unretained-evidence",
      evidence: { normalized_result: { kind: "summary" } },
    },
    reported_limits: {
      retained_representation_bytes: maximum,
      maximum_representation_bytes: maximum,
    },
  });
  const continuation = z
    .object({
      name: z.literal("inspect_analysis_view"),
      arguments: toolContract("inspect_analysis_view").inputSchema,
    })
    .parse(error.details?.continuation);
  expect(continuation.arguments).toEqual({
    source: reference,
    view: { kind: "evidence-json", offset: 0 },
    retain_page: false,
  });

  const chunks: string[] = [];
  let offset = 0;
  for (;;) {
    const reply = await client.callTool({
      name: continuation.name,
      arguments: {
        ...continuation.arguments,
        view: { ...continuation.arguments.view, offset },
      },
    });
    const page = analysisViewResultSchema.parse(
      structuredEvidence(reply).normalized_result,
    );
    if (page.kind !== "evidence-json") throw new Error("Expected a JSON page");
    expect(page.parent_evidence_id).toBe(parent.evidence_id);
    chunks.push(page.text);
    const next = page.coverage.next_offset;
    if (next === null) break;
    expect(next).toBeGreaterThan(offset);
    offset = next;
  }
  expect(JSON.parse(chunks.join(""))).toEqual(retained);
  expect(session.investigationStatistics()).toEqual(atCapacity);
});

it("names the retained trace and a smaller page when a selected page is oversized", async () => {
  const budget = 64 * 1024;
  const { session, inputs, reply } = await connect("compact", budget);
  const selection = {
    kind: "feature-trace",
    collection: "nodes",
    include_observations: true,
    limit: 64,
  };
  const failed = parseMcpToolError(
    await reply("trace_application_feature", { ...inputs, view: selection }),
  ).error;
  expect(failed.code).toBe("resource_constraint");
  const limits = z
    .object({ details: z.object({ reported_limits: jsonObjectSchema }) })
    .parse(failed).details.reported_limits;
  const reference = z
    .object({ kind: z.literal("retained-evidence"), evidence_id: z.string() })
    .parse(limits.evidence_reference);
  const parent = parseEvidence(session.evidenceById(reference.evidence_id));
  expect(parent.operation).toBe("trace_application_feature");
  const nodes = traced(parent).graph!.nodes;
  const continuation = z
    .object({
      name: z.literal("inspect_analysis_view"),
      arguments: toolContract("inspect_analysis_view").inputSchema,
    })
    .parse(limits.continuation);
  expect(continuation.arguments).toMatchObject({
    source: reference,
    view: { ...selection, offset: 0, limit: 32 },
  });
  const page = await reply(continuation.name, {
    ...continuation.arguments,
    view: { ...continuation.arguments.view, limit: 2 },
  });
  expect(page.isError, JSON.stringify(page).slice(0, 500)).not.toBe(true);
  expect(bytes(page)).toBeLessThan(budget);
  const view = analysisViewResultSchema.parse(
    parseEvidence(page.structuredContent).normalized_result,
  );
  if (view.kind !== "feature-trace") throw new Error("Expected trace page");
  expect((view.items as Row[]).map(({ node_id: id }) => id)).toEqual(
    nodes.slice(0, 2).map(({ node_id: id }) => id),
  );
});

it("commits no session facts when cancelled after the trace completes", async () => {
  const session = createTestBinarySession(() => {
    throw new Error("No deep provider");
  });
  const traceExecution = traceApplicationFeatureEvidence(
    JAVASCRIPT_FEATURE_TRACE_EXAMPLE,
  );
  if (!traceExecution.ok) throw traceExecution.error;
  const inspectView =
    analysisViewService.inspectAnalysisViewValidatedInterruptibly;
  const projector = vi.spyOn(
    analysisViewService,
    "inspectAnalysisViewValidatedInterruptibly",
  );
  onTestFinished(async () => {
    projector.mockRestore();
    await session.close();
  });
  const deliver = (
    view: { readonly kind: "summary" } | undefined,
    signal: AbortSignal,
  ) =>
    deliverApplicationExecution(
      createToolResultDelivery(undefined),
      {
        evidenceById: (id) => session.evidenceById(id),
        recordEvidence: (evidence) => session.recordEvidence(evidence),
      },
      toolContract("trace_application_feature"),
      settledExecution(traceExecution.value),
      view,
      signal,
    );
  const before = session.exportEvidenceBundle();
  for (const [view, queued] of [
    [undefined, false],
    [{ kind: "summary" }, false],
    [{ kind: "summary" }, true],
  ] as const) {
    const cancelled = new AbortController();
    const abort = () => cancelled.abort(new Error("client cancelled"));
    if (queued) setImmediate(abort);
    else abort();
    const delivered = await deliver(view, cancelled.signal);
    expect(parseMcpToolError(delivered)).toMatchObject({
      error: { code: "cancelled" },
    });
    expect(session.exportEvidenceBundle()).toEqual(before);
    expect(projector).not.toHaveBeenCalled();
  }
  const duringProjection = new AbortController();
  projector.mockImplementationOnce(async (...args) => {
    const result = await inspectView(...args);
    setImmediate(() => duringProjection.abort(new Error("client cancelled")));
    return result;
  });
  const interrupted = await deliver(
    { kind: "summary" },
    duringProjection.signal,
  );
  expect(parseMcpToolError(interrupted)).toMatchObject({
    error: { code: "cancelled" },
  });
  expect(session.exportEvidenceBundle()).toEqual(before);
  expect(projector).toHaveBeenCalledOnce();

  projector.mockClear();
  const active = await deliver(
    { kind: "summary" },
    new AbortController().signal,
  );
  expect(active.isError).not.toBe(true);
  expect(projector).toHaveBeenCalledOnce();
});

it.each(["ordinary", "oversized-singleton"] as const)(
  "preserves feature-trace rows across %s byte-bounded MCP pages",
  async (mode) => {
    const payloads =
      mode === "ordinary"
        ? Array.from(
            { length: 16 },
            (_, idx) => `p_${String(idx)}_${"a".repeat(150_000)}`,
          )
        : ["head", `big_${"x".repeat(1_200_000)}`, "tail"];
    const filterEdges = mode === "ordinary";
    const report = buildFeatureTraceReport(payloads, {
      includeHandoffs: true,
      sortNodesByDigest: mode === "oversized-singleton",
    });
    const graph = report.graph!;
    const oversizedEdgeIndex = graph.edges.findIndex((edge) =>
      edge.evidence.limitations.some((line) => line.length > 1_000_000),
    );
    const expectedRows = {
      paths: report.paths,
      nodes: graph.nodes.map(({ node_id, observations }) =>
        expect.objectContaining({ node_id, observations }),
      ),
      edges: graph.edges.filter(
        ({ relation }) => !filterEdges || relation === "calls",
      ),
      native_handoffs: report.native_handoffs,
    };
    const parent = createEvidence(
      { kind: "unknown", reason: "not-observed" },
      { id: "feature-trace-mcp-test", name: "Feature Trace MCP", version: "1" },
      {
        predicateType: "rea.analysis",
        operation: "trace_application_feature",
        parameters: {},
        result: report,
      },
    );
    const session = createTestBinarySession(() => {
      throw new Error("selected views must not start a deep provider");
    });
    const { client } = await createApplicationMcpHarness({
      session,
      schemaValidator: schemaValidation,
    });
    expect(session.recordEvidence(parent).ok).toBe(true);

    for (const collection of [
      "paths",
      "nodes",
      "edges",
      "native_handoffs",
    ] as const) {
      const total =
        collection === "edges" && filterEdges
          ? payloads.length / 2
          : payloads.length;
      const rows: unknown[] = [];
      const offsets: Array<number | null> = [];
      const pageSizes: number[] = [];
      const pageBytes: number[] = [];
      let next: number | null = 0;
      while (next !== null) {
        const reply = await client.callTool({
          name: "inspect_analysis_view",
          arguments: {
            source: {
              kind: "retained-evidence",
              evidence_id: parent.evidence_id,
            },
            view: {
              kind: "feature-trace",
              collection,
              ...(collection === "nodes" ? { include_observations: true } : {}),
              ...(collection === "edges" && filterEdges
                ? { where: { relations: ["calls"] } }
                : {}),
              offset: next,
              limit: payloads.length,
            },
          },
        });
        expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
        const page = analysisViewResultSchema.parse(
          parseEvidence(reply.structuredContent).normalized_result,
        );
        if (
          page.kind !== "feature-trace" ||
          page.view.collection !== collection
        )
          throw new Error("Expected feature-trace page");
        const bytes = Buffer.byteLength(JSON.stringify(page));
        if (mode === "ordinary")
          expect(bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
        expect(page.coverage.total).toBe(total);
        expect(page.items.length).toBeGreaterThan(0);
        rows.push(...page.items);
        pageSizes.push(page.items.length);
        pageBytes.push(bytes);
        next = page.coverage.next_offset;
        offsets.push(next);
        expect(offsets.length).toBeLessThanOrEqual(total);
      }
      if (mode === "oversized-singleton") {
        const bigIndex = collection === "edges" ? oversizedEdgeIndex : 1;
        const expectedOffsets =
          bigIndex === 0
            ? [1, null]
            : bigIndex === payloads.length - 1
              ? [bigIndex, null]
              : [bigIndex, bigIndex + 1, null];
        expect(offsets).toEqual(expectedOffsets);
        const oversizedPages = pageBytes.flatMap((bytes, pageIndex) =>
          bytes > ANALYSIS_VIEW_PAGE_BYTES ? [pageIndex] : [],
        );
        expect(oversizedPages).toHaveLength(1);
        expect(pageSizes[oversizedPages[0]!]).toBe(1);
      } else {
        expect(offsets.length).toBeGreaterThan(1);
      }
      expect(rows).toEqual(expectedRows[collection]);
    }
  },
);
