import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { createOwnedMcpStdioTransport } from "./owned-mcp-stdio.mjs";
import { createVerifierCommands } from "./verify-commands.mjs";

import { ArtifactResourceScope } from "../../dist/resources/ArtifactResourceScope.js";
import { AnalysisCleanupLease } from "../../dist/resources/AnalysisCleanupLease.js";
import { withVerifierCleanup } from "./verifier-cleanup.mjs";

import { parseEvidence } from "../../dist/domain/evidence.js";
import { analysisProfileSchema } from "../../dist/domain/analysisProfile.js";
import { nativeValueTraceSchema } from "../../dist/domain/native/nativeValueTrace.js";
import {
  requireMcpEvidenceBundle,
  requireMcpLifecycleResult,
  requireMcpOutput,
} from "./mcp-verifier-results.mjs";
import { verifyGhidraBoundaries } from "./real-ghidra-boundaries.mjs";
import { verifyLegacyValueScopeSnapshot } from "./ghidra-value-scope-snapshot-e2e.mjs";
import { verifyGhidraProjectIdentity } from "./real-ghidra-project-identity.mjs";
import { verifyGhidraSocketBoundary } from "./real-ghidra-socket-boundary.mjs";
import {
  completeEvidenceCliArguments,
  completeEvidenceClient,
} from "./complete-evidence.mjs";

const defaultEntrypoint = fileURLToPath(new URL("../rea.mjs", import.meta.url));
const environment = () => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  ...(process.env.NODE_OPTIONS === undefined
    ? {}
    : { NODE_OPTIONS: process.env.NODE_OPTIONS }),
  REA_LOG_LEVEL: "silent",
  REA_ANALYSIS_PROVIDER: "ghidra",
  HOPPER_LAUNCHER_PATH: "/rea-unconfigured-deep-provider/hopper",
  ...(process.env.GHIDRA_INSTALL_DIR === undefined
    ? {}
    : { GHIDRA_INSTALL_DIR: process.env.GHIDRA_INSTALL_DIR }),
  ...(process.env.JAVA_HOME === undefined
    ? {}
    : { JAVA_HOME: process.env.JAVA_HOME }),
  ...(process.env.GHIDRA_HEADLESS_MAXMEM === undefined
    ? {}
    : { GHIDRA_HEADLESS_MAXMEM: process.env.GHIDRA_HEADLESS_MAXMEM }),
  ...(process.env.GHIDRA_MAXMEM === undefined
    ? {}
    : { GHIDRA_MAXMEM: process.env.GHIDRA_MAXMEM }),
  ...(process.env._JAVA_OPTIONS === undefined
    ? {}
    : { _JAVA_OPTIONS: process.env._JAVA_OPTIONS }),
  // Linux JVMs encode file names from the locale; without one they replace
  // the non-ASCII runtime paths the socket boundary control selects.
  ...Object.fromEntries(
    ["LANG", "LC_ALL", "LC_CTYPE"]
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]]),
  ),
});

const verifyGraph = (
  input,
  evidenceLinks,
  target,
  procedure,
  globalAddress,
) => {
  const graph = nativeValueTraceSchema.parse(input);
  assert.equal(graph.target_sha256, target.sha256);
  assert.equal(graph.seed, procedure);
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const kind of ["argument-binding", "parameter-use", "return-binding"]) {
    const edges = graph.edges.filter((edge) => edge.kind === kind);
    assert.ok(edges.length > 0, `Real native dependency graph lacks ${kind}`);
    for (const edge of edges) {
      const source = nodes.get(edge.source);
      const destination = nodes.get(edge.target);
      assert.ok(source, `Missing source node ${edge.source}`);
      assert.ok(destination, `Missing target node ${edge.target}`);
      assert.equal(edge.status, "derived");
      if (kind === "argument-binding") {
        assert.match(source.operation?.opcode ?? "", /^CALL(?:IND)?$/u);
        assert.equal(destination.kind, "parameter");
        assert.equal(edge.input_index, destination.parameter.ordinal + 1);
      } else if (kind === "parameter-use") {
        assert.equal(source.kind, "parameter");
        assert.ok(destination.operation.inputs[edge.input_index]);
      } else {
        assert.equal(source.operation?.opcode, "RETURN");
        assert.match(destination.operation?.opcode ?? "", /^CALL(?:IND)?$/u);
        assert.equal(edge.input_index, 1);
      }
    }
  }
  assert.ok(
    graph.nodes.some((node) =>
      node.operation?.inputs.some((value) => value.location === globalAddress),
    ),
    "Source-owned global operand is absent from the real dependency graph",
  );
  for (const procedure of graph.procedures) {
    assert.equal(procedure.provider, "ghidra");
    assert.match(procedure.analysis_profile_digest, /^[a-f0-9]{64}$/u);
    assert.ok(
      evidenceLinks.includes(procedure.evidence_id),
      `Trace Evidence does not link procedure Evidence ${procedure.evidence_id}`,
    );
  }
  const procedureEvidence = new Set(
    graph.procedures.map(({ evidence_id }) => evidence_id),
  );
  for (const evidenceId of graphEvidenceIds(graph))
    assert.ok(
      procedureEvidence.has(evidenceId),
      `Graph fact cites Evidence ${evidenceId} outside its procedures`,
    );
  return graph;
};

/** Every evidence_id a dependency graph cites, at any depth. */
const graphEvidenceIds = (graph) => {
  const ids = [];
  JSON.stringify(graph, (key, value) => {
    if (key === "evidence_id") ids.push(value);
    return value;
  });
  return ids;
};

/**
 * Replace each cited upstream Evidence ID with the procedure it records. The
 * CLI and an MCP session record the same analysis with different envelopes
 * (caller input path, session limitations stated once), so their record IDs
 * differ while the graphs must cite the same procedures.
 */
const graphByProcedureEvidence = (graph) => {
  const procedures = new Map(
    graph.procedures.map(({ evidence_id, address }) => [
      evidence_id,
      `procedure:${address}`,
    ]),
  );
  return JSON.parse(
    JSON.stringify(graph, (key, value) =>
      key === "evidence_id" ? procedures.get(value) : value,
    ),
  );
};

/** Verify real Ghidra dependency composition through production CLI and stdio MCP. */
export async function verifyNativeValueE2e(
  target,
  procedure,
  globalAddress,
  { entrypoint = defaultEntrypoint } = {},
) {
  const workspace = await mkdtemp(join(tmpdir(), "rea-native-values-e2e-"));
  const runtime = join(
    workspace,
    `runtime${process.platform === "win32" ? "" : " with spaces"}-${"x".repeat(100)}`,
  );
  const resources = new ArtifactResourceScope();
  let cleanupConfirmed = false;
  let independentControlsStarted = false;
  let completed = false;
  const closeResources = async () => {
    await resources.close();
    cleanupConfirmed = true;
  };
  let workspaceRemoved = false;
  // The parent lease owns both the remaining children and workspace removal.
  // Retrying an individual child alone cannot retire the parent directory.
  const workspaceLease = new AnalysisCleanupLease(async () => {
    if (independentControlsStarted && !completed)
      throw new Error(
        "Independent verifier control completion remains unconfirmed",
      );
    if (!cleanupConfirmed) await closeResources();
    await rm(workspace, { recursive: true, force: true });
    workspaceRemoved = true;
  }, [workspace]);
  try {
    return await withVerifierCleanup(async () => {
      await mkdir(runtime);
      const env = { ...environment(), TMPDIR: runtime };
      const commands = await createVerifierCommands();
      resources.retain({
        kind: "lease",
        resource: "native value CLI",
        lease: AnalysisCleanupLease.forCloseOwner(commands, "native value CLI"),
      });
      const result = await withVerifierCleanup(
        () =>
          verifyNativeValueAdapters(
            target,
            procedure,
            globalAddress,
            entrypoint,
            env,
            resources,
            commands,
          ),
        [closeResources],
      );
      independentControlsStarted = true;
      const projectIdentity = await verifyGhidraProjectIdentity({
        target,
        entrypoint,
        env,
      });
      const socketBoundary = await verifyGhidraSocketBoundary({
        target,
        procedure,
        entrypoint,
        env,
      });
      completed = true;
      return {
        ...result,
        project_identity: projectIdentity,
        socket_boundary: socketBoundary,
      };
    }, [
      async () => {
        // Before SDK construction there are no native owners, but still require
        // the scope's positive completion before retiring this workspace.
        if (!resources.hasPending) await workspaceLease.release();
      },
    ]);
  } catch (cause) {
    if (!workspaceRemoved)
      throw Object.assign(
        new Error(
          `Native value verifier workspace retained at ${workspace}; cleanup or independent control completion remains unconfirmed.`,
          { cause },
        ),
        { retained_workspace: workspace, cleanupLeases: [workspaceLease] },
      );
    throw cause;
  }
}

async function verifyNativeValueAdapters(
  target,
  procedure,
  globalAddress,
  entrypoint,
  env,
  resources,
  commands,
) {
  const { stdout } = await commands.exec(
    process.execPath,
    [
      entrypoint,
      ...(await completeEvidenceCliArguments([
        "trace-native-values",
        target.path,
        procedure,
        "--provider",
        "ghidra",
        "--max-depth",
        "2",
        "--max-functions",
        "8",
        "--limit",
        "5000",
        "--json",
      ])),
    ],
    { env, timeout: 240000, maxBuffer: 72 * 1024 * 1024 },
  );
  const evidence = parseEvidence(JSON.parse(stdout));
  assert.equal(evidence.operation, "trace_native_values");
  assert.equal(evidence.provider.id, "rea-workflow");
  const workflowProfile = analysisProfileSchema.parse(
    evidence.analysis_profile,
  );
  assert.equal(workflowProfile.provider.id, "rea-workflow");
  const upstreamProfile = analysisProfileSchema.parse(
    workflowProfile.parameters.upstream_analysis_profile,
  );
  assert.equal(upstreamProfile.provider.id, "ghidra");
  const cliGraph = verifyGraph(
    evidence.normalized_result,
    evidence.evidence_links,
    target,
    procedure,
    globalAddress,
  );
  for (const procedure of cliGraph.procedures)
    assert.equal(procedure.analysis_profile_digest, upstreamProfile.digest);
  const transport = await createOwnedMcpStdioTransport({
    command: process.execPath,
    arguments: [entrypoint, "mcp"],
    hostEnvironment: env,
    cwd: process.cwd(),
    expectedCommand: null,
    sweepTokenOwnedProcesses: true,
  });
  const client = completeEvidenceClient(
    new Client({ name: "native-values-real-e2e", version: "1" }),
  );
  for (const [resource, owner] of [
    ["native value MCP client", client],
    ["native value MCP transport", transport],
  ])
    resources.retain({
      kind: "lease",
      resource,
      lease: AnalysisCleanupLease.forCloseOwner(owner, resource),
    });
  let boundaries;
  await client.connect(transport);
  const opened = await client.callTool(
    {
      name: "open_binary",
      arguments: { path: target.path, provider_id: "ghidra" },
    },
    { timeout: 180000 },
  );
  assert.notEqual(opened.isError, true, JSON.stringify(opened));
  const inventoryReply = await client.callTool({
    name: "binary_session",
    arguments: {},
  });
  const inventory = requireMcpLifecycleResult(inventoryReply, "binary_session");
  assert.ok(
    inventory.tool_availability.some(
      (tool) => tool.name === "trace_native_values" && tool.available,
    ),
    "Native value tracing is unavailable in real provider discovery",
  );
  const result = await client.callTool(
    {
      name: "trace_native_values",
      arguments: { procedure, max_depth: 2, max_functions: 8, limit: 5000 },
    },
    { timeout: 180000 },
  );
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.notEqual(result.structuredContent, undefined);
  const mcpEvidence = parseEvidence(
    requireMcpOutput(result, "trace_native_values"),
  );
  assert.equal(mcpEvidence.operation, "trace_native_values");
  assert.equal(mcpEvidence.provider.id, "rea-workflow");
  assert.deepEqual(mcpEvidence.analysis_profile, workflowProfile);
  const mcpGraph = verifyGraph(
    mcpEvidence.normalized_result,
    mcpEvidence.evidence_links,
    target,
    procedure,
    globalAddress,
  );
  assert.ok(
    mcpGraph.limitations.some(
      (value) =>
        value.includes("analyze_function") &&
        value.includes("LOAD and STORE") &&
        value.includes("address varnodes"),
    ),
  );
  assert.deepEqual(mcpEvidence.normalized_result, mcpGraph);
  assert.deepEqual(
    graphByProcedureEvidence(mcpGraph),
    graphByProcedureEvidence(cliGraph),
  );
  const warmReply = await client.callTool(
    {
      name: "trace_native_values",
      arguments: { procedure, max_depth: 2, max_functions: 8, limit: 3 },
    },
    { timeout: 180000 },
  );
  const warmEvidence = parseEvidence(
    requireMcpOutput(warmReply, "trace_native_values"),
  );
  const warmGraph = nativeValueTraceSchema.parse(
    warmEvidence.normalized_result,
  );
  const analyzed = await client.callTool(
    {
      name: "analyze_function",
      arguments: { procedure, detail: "complete" },
    },
    { timeout: 180000 },
  );
  assert.notEqual(analyzed.isError, true, JSON.stringify(analyzed));
  assert.notEqual(analyzed.structuredContent, undefined);
  const functionEvidence = parseEvidence(
    requireMcpOutput(analyzed, "analyze_function"),
  );
  assert.equal(functionEvidence.operation, "analyze_function");
  assert.equal(functionEvidence.provider.id, "ghidra");
  const flow = functionEvidence.normalized_result.native_value_flow;
  assert.equal(flow.available, true);
  const identifiesEffectScope = (value) =>
    value.includes("LOAD and STORE") && value.includes("address varnodes");
  assert.ok(flow.limitations.some(identifiesEffectScope));
  const effectsView = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: {
        kind: "retained-evidence",
        evidence_id: functionEvidence.evidence_id,
      },
      view: { kind: "native", facet: "value_flow_effects" },
    },
  });
  assert.notEqual(effectsView.isError, true, JSON.stringify(effectsView));
  const effectsPage = requireMcpOutput(effectsView, "inspect_analysis_view");
  assert.ok(
    effectsPage.normalized_result.limitations.some(identifiesEffectScope),
  );
  assert.deepEqual(
    functionEvidence.normalized_result.facet_availability,
    Object.fromEntries(
      [
        "pseudocode",
        "assembly",
        "comments",
        "callers",
        "callees",
        "references",
        "strings_names",
        "cfg",
      ].map((facet) => [facet, { available: true }]),
    ),
  );
  assert.equal(functionEvidence.relationship_coverage?.status, "complete");
  assert.ok(
    functionEvidence.relationship_coverage.diagnostics.some((diagnostic) =>
      diagnostic.includes("indirect calls remain unknown"),
    ),
  );
  const functionProfile = analysisProfileSchema.parse(
    functionEvidence.analysis_profile,
  );
  assert.deepEqual(functionProfile, upstreamProfile);
  await verifyLegacyValueScopeSnapshot(client, {
    target,
    procedure,
    observed: functionEvidence,
    env,
  });
  const comparisonEvidence = await compareRetainedFunctionEvidence(
    client,
    functionEvidence,
  );
  assert.equal(
    comparisonEvidence.normalized_result.status,
    "unchanged",
    JSON.stringify(comparisonEvidence.normalized_result.dimensions),
  );
  assert.ok(
    comparisonEvidence.evidence_links.includes(functionEvidence.evidence_id),
  );
  await verifyUnresolvedCallEvidence(client);
  const bundleReply = await client.callTool({
    name: "get_evidence_bundle",
    arguments: {},
  });
  assert.ok(
    bundleReply.structuredContent,
    "MCP omitted structured Evidence bundle",
  );
  const bundle = requireMcpEvidenceBundle(bundleReply);
  for (const [evidence, graph] of [
    [mcpEvidence, mcpGraph],
    [warmEvidence, warmGraph],
  ]) {
    for (const source of [
      ...graph.procedures,
      ...graph.nodes,
      ...graph.edges,
    ]) {
      assert.ok(evidence.evidence_links.includes(source.evidence_id));
      assert.equal(
        bundle.records.find(
          (record) => record.evidence_id === source.evidence_id,
        )?.operation,
        "analyze_function",
        `Missing source Evidence ${source.evidence_id}`,
      );
    }
  }
  for (const evidence of [mcpEvidence, functionEvidence, comparisonEvidence]) {
    assert.deepEqual(
      bundle.records.find(
        (record) => record.evidence_id === evidence.evidence_id,
      ),
      evidence,
    );
  }
  boundaries = await verifyGhidraBoundaries(client, {
    target,
    procedure,
    entrypoint,
    env,
    commands,
  });
  const closed = await client.callTool({
    name: "close_binary",
    arguments: {},
  });
  assert.notEqual(closed.isError, true, JSON.stringify(closed));
  const statusReply = await client.callTool({
    name: "binary_session",
    arguments: {},
  });
  assert.equal(
    requireMcpLifecycleResult(statusReply, "binary_session").open,
    false,
  );
  assert.deepEqual(
    (await readdir(env.TMPDIR)).filter((name) =>
      name.startsWith("rea-ghidra-"),
    ),
    [],
    "Ghidra left runtime files after close",
  );
  return {
    mocked: false,
    cli: true,
    stdio_mcp: true,
    inline_evidence: true,
    direct_function_comparison: true,
    boundaries,
    nodes: cliGraph.total_nodes,
    edges: cliGraph.total_edges,
    decompilations: cliGraph.decompilations,
    unknowns: cliGraph.unknowns.length,
  };
}

async function verifyUnresolvedCallEvidence(client) {
  const inventory = await client.callTool({
    name: "list_procedures",
    arguments: { detail: "complete" },
  });
  assert.notEqual(inventory.isError, true, JSON.stringify(inventory));
  assert.notEqual(inventory.structuredContent, undefined);
  const procedures = parseEvidence(
    requireMcpOutput(inventory, "list_procedures"),
  ).normalized_result;
  const indirect = procedures.find((item) =>
    item.value.endsWith("rea_ghidra_inventory_indirect"),
  );
  const leaf = procedures.find((item) =>
    item.value.endsWith("rea_ghidra_inventory_leaf"),
  );
  assert.ok(
    indirect && leaf,
    "Source fixture lacks the unresolved callback and its possible target",
  );
  const analyzed = await client.callTool(
    {
      name: "analyze_function",
      arguments: { procedure: indirect.address, detail: "complete" },
    },
    { timeout: 180000 },
  );
  assert.notEqual(analyzed.isError, true, JSON.stringify(analyzed));
  assert.notEqual(analyzed.structuredContent, undefined);
  const evidence = parseEvidence(
    requireMcpOutput(analyzed, "analyze_function"),
  );
  assert.equal(evidence.relationship_coverage?.status, "partial");
  assert.ok(evidence.normalized_result.unresolved_calls.length > 0);
  const traced = await client.callTool(
    {
      name: "trace_call_path",
      arguments: {
        start: indirect.address,
        goal: leaf.address,
        direction: "forward",
      },
    },
    { timeout: 180000 },
  );
  assert.notEqual(traced.isError, true, JSON.stringify(traced));
  assert.notEqual(traced.structuredContent, undefined);
  const trace = parseEvidence(
    requireMcpOutput(traced, "trace_call_path"),
  ).normalized_result;
  assert.equal(trace.goal_status, "unknown");
  assert.equal(trace.truncated, true);
  assert.ok(trace.residual_unknowns.length > 0);
  const compared = await compareRetainedFunctionEvidence(client, evidence);
  assert.equal(compared.normalized_result.status, "unknown");
}

/** Compare an already admitted function record without retransmitting its payload. */
export async function compareRetainedFunctionEvidence(client, evidence) {
  const reference = {
    kind: "retained-evidence",
    evidence_id: evidence.evidence_id,
  };
  const compared = await client.callTool(
    {
      name: "compare_functions",
      arguments: {
        left: reference,
        right: reference,
      },
    },
    { timeout: 180000 },
  );
  assert.notEqual(compared.isError, true, JSON.stringify(compared));
  assert.notEqual(compared.structuredContent, undefined);
  return parseEvidence(requireMcpOutput(compared, "compare_functions"));
}
