import { fileIdentity } from "../../fixtures/evidenceSubject.js";
import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterAll, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { JAVASCRIPT_FEATURE_TRACE_EXAMPLE } from "../../../src/contracts/javascript/javascriptApplicationWorkflowExamples.js";
import { JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE } from "../../../src/contracts/javascript/javascriptRuntimeReconciliationExample.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { digestCanonicalValue } from "../../../src/domain/canonicalDigest.js";
import {
  createEvidence,
  parseEvidence,
  type Evidence,
} from "../../../src/domain/evidence.js";
import {
  createJavaScriptApplicationEdge,
  createJavaScriptApplicationGraph,
  createJavaScriptApplicationNode,
} from "../../../src/domain/javascript/javascriptApplicationGraph.js";
import { javascriptApplicationAnalysisResultSchema } from "../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import { applicationFeatureTraceResultSchema } from "../../../src/domain/javascript/javascriptFeatureTraceSchemas.js";
import { jsonObjectSchema } from "../../../src/domain/jsonValue.js";
import { createServer } from "../../../src/server/createServer.js";
import { deliverApplicationExecution } from "../../../src/server/deliverApplicationExecution.js";
import { settledExecution } from "../../../src/application/ApplicationToolExecutions.js";
import { traceApplicationFeatureEvidence } from "../../../src/application/javascript/JavaScriptApplicationWorkflowService.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { analyzeJavaScriptApplication } from "../../support/javascriptApplicationScope.js";
import { structuredEvidence } from "../../support/mcp/toolResult.js";

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

type Trace = z.output<typeof applicationFeatureTraceResultSchema>;
type Row = Record<string, unknown>;

const CHANNELS = ["save-0", "save-1", "save-2"];

/** A small Electron application whose IPC handlers reach storage and network endpoints. */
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
    // Distinct opaque addon bytes give two content-identified native handoffs.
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
  return { client, session, inputs, reply, call };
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
    // Select first: the view call alone must retain the complete parent.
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
    expect(ajv.validateSchema(traceTool.inputSchema)).toBe(true);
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
    expect(
      ajv.validate(traceTool.inputSchema, { ...inputs, view: request }),
    ).toBe(true);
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
    // The advertised page contract binds each collection to its own rows.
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

/** Page the retained parent through inspect_analysis_view without re-running the trace. */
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
  // Successive small pages reproduce each complete collection in retained order.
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

  // Views owned by other parents, and unknown filter values, are rejected rather than reinterpreted.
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
  const client = new Client(
    { name: "feature-trace-fixed", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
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
  // A selected initial view also fits where the complete reply cannot.
  const summary = await call("trace_application_feature", {
    ...inputs,
    view: { kind: "summary" },
  });
  expect(summary.evidence.normalized_result).toMatchObject({
    parent_evidence_id: parent.evidence_id,
  });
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
  // The reference names the retained trace, not the page record that did not fit.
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
  // The retained parent pages the same selection once the page fits.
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
  const before = session.exportEvidenceBundle();
  for (const view of [undefined, { kind: "summary" } as const]) {
    const cancelled = new AbortController();
    cancelled.abort(new Error("client cancelled"));
    // Cancellation can only arrive between completion and commit through this
    // staging step, which the public workflow cannot schedule deterministically.
    const delivered = await deliverApplicationExecution(
      createToolResultDelivery(undefined),
      {
        evidenceById: (id) => session.evidenceById(id),
        recordEvidence: (evidence) => session.recordEvidence(evidence),
      },
      toolContract("trace_application_feature"),
      settledExecution(traceExecution.value),
      view,
      cancelled.signal,
    );
    // Same contract as compare_source_to_bundle: a cancelled request leaves the session unchanged.
    expect(parseMcpToolError(delivered)).toMatchObject({
      error: { code: "cancelled" },
    });
    expect(session.exportEvidenceBundle()).toEqual(before);
  }
});

it.each(["ordinary", "oversized-singleton"] as const)(
  "preserves feature-trace rows across %s byte-bounded MCP pages",
  async (mode) => {
    const payloads =
      mode === "ordinary"
        ? Array.from(
            { length: 16 },
            (_, idx) => `p_${String(idx)}_${"a".repeat(90_000)}`,
          )
        : ["head", `big_${"x".repeat(1_200_000)}`, "tail"];
    const appEv = JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE;
    const appAnalysis = javascriptApplicationAnalysisResultSchema.parse(
      appEv.normalized_result,
    );
    const templateObs = appAnalysis.graph.nodes[0]!.observations[0]!;
    const digests = Array.from({ length: payloads.length }, (_, index) => {
      const sha256 = String((index % 9) + 1).repeat(63) + String(index % 10);
      const probe = createJavaScriptApplicationNode({
        kind: "javascript-asset",
        identity: {
          strategy: "content-digest",
          stability: "global-exact",
          sha256,
        },
        observations: [
          {
            label: "probe",
            properties: {},
            evidence: templateObs.evidence,
          },
        ],
      });
      return { sha256, node_id: probe.node_id };
    });
    if (mode === "oversized-singleton")
      digests.sort((left, right) =>
        left.node_id < right.node_id
          ? -1
          : left.node_id > right.node_id
            ? 1
            : 0,
      );
    const nodes = payloads.map((payload, index) => {
      const sha256 = digests[index]!.sha256;
      const path = `src/mcp-node-${String(index)}.js`;
      return createJavaScriptApplicationNode({
        kind: "javascript-asset",
        identity: {
          strategy: "content-digest",
          stability: "global-exact",
          sha256,
        },
        observations: [
          {
            label: path,
            properties: { path, payload },
            evidence: {
              ...templateObs.evidence,
              artifact: {
                available: true,
                artifact_id: `art_${sha256}`,
                sha256,
              },
              location: {
                available: true,
                value: { kind: "artifact-path", path },
              },
            },
          },
        ],
      });
    });
    const edges = payloads.map((payload, index) =>
      createJavaScriptApplicationEdge({
        relation: index % 2 === 0 ? "calls" : "imports",
        source_node_id: nodes[(index + 1) % nodes.length]!.node_id,
        target_node_id: nodes[index]!.node_id,
        properties: {},
        evidence: {
          ...templateObs.evidence,
          location: {
            available: true,
            value: {
              kind: "artifact-path",
              path: `src/mcp-node-${String(index)}.js`,
            },
          },
          limitations: [payload],
        },
      }),
    );
    const graph = createJavaScriptApplicationGraph({
      schema: "JavaScriptApplicationGraph",
      root_node_ids: [nodes[0]!.node_id],
      nodes,
      edges,
      coverage: appAnalysis.graph.coverage,
      limitations: [],
    });
    const oversizedEdgeIndex = graph.edges.findIndex((edge) =>
      edge.evidence.limitations.some((line) => line.length > 1_000_000),
    );
    const handoffs = payloads.map((payload, index) => ({
      native_node_id: nodes[index]!.node_id,
      artifact_sha256: String((index % 9) + 1).repeat(64),
      artifact_path: `native/${String(index)}.node`,
      export_node_ids: [nodes[index]!.node_id],
      requested_exports: [payload],
      status: "requires-provider-analysis" as const,
      providers: [],
      evidence_ids: [],
      recommended_tools: ["open_binary" as const],
    }));
    const report = applicationFeatureTraceResultSchema.parse({
      trace_id: `jatr_${digestCanonicalValue({ graph_id: graph.graph_id })}`,
      source_evidence_id: appEv.evidence_id,
      source_graph_id: graph.graph_id,
      seed: {
        kind: "module",
        value: "src/mcp-node-0.js",
        match: "exact",
        case_sensitive: false,
      },
      direction: "both",
      seed_matches: nodes.map((node) => ({
        node_id: node.node_id,
        kind: node.kind,
        basis: "identity" as const,
        field: "path",
      })),
      graph,
      paths: payloads.map((payload, index) => ({
        path_id: `jatp_${digestCanonicalValue({ index, id: nodes[index]!.node_id })}`,
        start_node_id: nodes[(index + 1) % nodes.length]!.node_id,
        end_node_id: nodes[index]!.node_id,
        end_kind: nodes[index]!.kind,
        node_ids: [
          nodes[(index + 1) % nodes.length]!.node_id,
          nodes[index]!.node_id,
        ],
        edge_ids: [edges[index]!.edge_id],
        authorities: [payload],
        contains_inference: false,
      })),
      native_handoffs: handoffs,
      summary: {
        matched_seeds: nodes.length,
        traced_nodes: nodes.length,
        traced_edges: edges.length,
        terminal_paths: payloads.length,
        native_handoffs: handoffs.length,
        observed_facts: nodes.length,
        inferred_facts: 0,
        unknown_facts: 0,
        unavailable_facts: 0,
      },
      coverage: {
        status: "complete-within-source",
        source_graph_status: graph.coverage.status,
        total_seed_matches: nodes.length,
      },
      evidence_links: [appEv.evidence_id],
      limitations: [],
    });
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
        expect(page.coverage.total).toBe(payloads.length);
        expect(page.items.length).toBeGreaterThan(0);
        rows.push(...page.items);
        pageSizes.push(page.items.length);
        pageBytes.push(bytes);
        next = page.coverage.next_offset;
        offsets.push(next);
        expect(offsets.length).toBeLessThanOrEqual(payloads.length);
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
      expect(rows).toHaveLength(payloads.length);
    }
  },
);
