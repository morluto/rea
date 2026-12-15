import { z } from "zod";
import { withCanonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { evidenceRecordSelectionSchema } from "../../../src/domain/evidenceRecordSummary.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, describe, expect, it } from "vitest";

import type {
  AnalysisOperationPort,
  AnalysisProvider,
} from "../../../src/ports/AnalysisProvider.js";
import { createAnalysisExecution } from "../../../src/ports/AnalysisProvider.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisCancelledError,
  AnalysisOutputError,
} from "../../../src/domain/analysisErrorCore.js";
import { createAnalysisProfile } from "../../../src/domain/analysisProfile.js";
import {
  AGENT_RESULT_BUDGET_ENVIRONMENT,
  agentBudgetSummaryResultOf,
} from "../../../src/domain/agentResultBudget.js";
import { MINIMUM_AGENT_RESULT_BUDGET_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import { parseEvidence, evidenceSchema } from "../../../src/domain/evidence.js";
import { batchDecompileResultSchema } from "../../../src/domain/native/batchDecompile.js";
import { ENHANCED_TOOL_CONTRACTS } from "../../../src/contracts/enhancedToolContracts.js";
import type { RelationshipCoverage } from "../../../src/domain/relationshipCoverage.js";
import { err, ok as resultOk } from "../../../src/domain/result.js";
import {
  enhancedInputSchemas,
  MAX_ENHANCED_RECORDS,
} from "../../../src/contracts/enhancedInputs.js";
import { createServer } from "../../../src/server/createServer.js";

import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { minimalMachoImage } from "../../fixtures/nativeHeaders.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { connectFixtureClient } from "../../support/mcp/mcpFixture.js";
import {
  closeEnhancedToolResources,
  connect,
  jsonResult,
  resources,
} from "./enhancedToolsHarness.js";
import {
  createFixtureProviderIdentity,
  observed as ok,
} from "../../fixtures/analysisExecution.js";

afterEach(closeEnhancedToolResources);

const relationshipExecution = (
  result: unknown,
  limitations: readonly string[] = [],
  relationshipCoverage?: RelationshipCoverage,
) =>
  resultOk(
    createAnalysisExecution(result, createFixtureProviderIdentity(), {
      limitations,
      ...(relationshipCoverage === undefined ? {} : { relationshipCoverage }),
    }),
  );

/** Session-backed delivery fixture with retained Evidence available to both adapters. */
const connectCallPathSession = async (
  callees: Readonly<Record<string, readonly string[]>>,
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  limitations: readonly string[] = [],
) => {
  const directory = await createTestTempDirectory("rea-call-path-budget-");
  const targetPath = join(directory, "fixture.macho");
  await writeFile(targetPath, minimalMachoImage(64));

  const providerIdentity = createFixtureProviderIdentity();
  const completeCoverage: RelationshipCoverage = {
    status: "complete",
    discovery: {
      callers: { status: "complete" },
      callees: { status: "complete" },
    },
  };
  const effects = {
    mutatesArtifact: false,
    launchesProcess: false,
    mayShowUi: false,
    mayAccessNetwork: false,
    mayWriteFilesystem: false,
    changesPermissions: false,
    requiresRoot: false,
  };
  const provider: AnalysisProvider = {
    identity: () => providerIdentity,
    capabilities: () =>
      (
        ["procedure_address", "procedure_callees", "procedure_callers"] as const
      ).map((operation) => ({
        provider: providerIdentity,
        operation,
        available: true,
        reason: null,
        cachePolicy: "live",
        limitations: [],
        effects,
      })),
    resolveAnalysisProfile: async () =>
      resultOk({
        profile: createAnalysisProfile(providerIdentity, { fixture: true }),
      }),
    createClient: () => ({
      execute: async (operation, parameters) => {
        if (operation === "health")
          return resultOk(createAnalysisExecution(null, providerIdentity));
        if (operation === "procedure_address")
          return relationshipExecution(String(parameters.procedure));
        if (operation === "procedure_callees") {
          const related = callees[String(parameters.procedure)] ?? [];
          return relationshipExecution(related, limitations, completeCoverage);
        }
        return err(
          new AnalysisCapabilityUnavailableError(
            providerIdentity.id,
            operation,
            `Unexpected operation: ${operation}`,
          ),
        );
      },
      close: async () => resultOk(null),
    }),
  };

  const session = createTestBinarySession(provider);
  resources.push({
    close: async () => {
      await session.close();
    },
  });
  const server = createServer({ kind: "session", session }, { environment });
  const client = await connectFixtureClient(
    server,
    { name: "trace-call-path-budget", version: "1.0.0" },
    resources,
  );

  const opened = await client.callTool({
    name: "open_binary",
    arguments: { path: targetPath },
  });
  expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);

  return client;
};
describe("enhanced MCP relationship limitations", () => {
  it("reports a node's relationship limitations once, in its coverage, and keeps observed edges", async () => {
    const limitation = "ARM64 call targets are only partially resolved.";
    const client = await connect({
      execute: async (name, arguments_) => {
        if (name === "procedure_address")
          return relationshipExecution(String(arguments_.procedure));
        if (name !== "procedure_callees")
          throw new Error(`Unexpected operation: ${name}`);
        return relationshipExecution(
          arguments_.procedure === "0x1" ? ["0x2"] : [],
          arguments_.procedure === "0x1" ? [limitation] : [],
          arguments_.procedure === "0x1"
            ? {
                status: "partial",
                limitations: [limitation],
                limited_directions: ["callees"],
              }
            : { status: "complete" },
        );
      },
    });
    const graph = await client.callTool({
      name: "get_call_graph",
      arguments: { address: "0x1", direction: "forward" },
    });
    expect(graph.isError).not.toBe(true);
    expect(graph.structuredContent).toMatchObject({
      normalized_result: {
        graph: {
          "0": [
            {
              address: "0x1",
              status: "ok",
              calls: ["0x2"],
              relationship_coverage: {
                status: "partial",
                limitations: [limitation],
              },
            },
          ],
        },
        limitations: [limitation],
      },
    });
    // The node does not repeat what its coverage already states.
    const root = (
      graph.structuredContent as {
        normalized_result: { graph: Record<string, object[]> };
      }
    ).normalized_result.graph["0"]?.[0];
    expect(root).not.toHaveProperty("limitations");
    const trace = await client.callTool({
      name: "trace_call_path",
      arguments: { start: "0x1", goal: "0x2", detail: "complete" },
    });
    expect(trace.isError).not.toBe(true);
    expect(trace.structuredContent).toMatchObject({
      normalized_result: {
        goal_status: "reached",
        traversal_path: ["0x1", "0x2"],
        edges: [{ source_address: "0x1", target_address: "0x2" }],
        truncated: true,
        residual_unknowns: [
          `Call relationships for 0x1 are limited: ${limitation}`,
        ],
      },
    });
  });
});

describe("enhanced MCP graph caveats", () => {
  it("keeps generic provider caveats visible without truncating complete relationships", async () => {
    const caveat = "Decompiler output may omit indirect calls.";
    const leafCaveat = "Source signatures are unavailable.";
    const client = await connect({
      execute: async (name, arguments_) => {
        if (name === "procedure_address")
          return relationshipExecution(String(arguments_.procedure));
        if (name !== "procedure_callees")
          throw new Error(`Unexpected operation: ${name}`);
        return relationshipExecution(
          arguments_.procedure === "0x1" ? ["0x2"] : [],
          arguments_.procedure === "0x1" ? [caveat] : [caveat, leafCaveat],
          { status: "complete" },
        );
      },
    });

    const graph = await client.callTool({
      name: "get_call_graph",
      arguments: { address: "0x1", direction: "forward" },
    });
    expect(graph.structuredContent).toMatchObject({
      limitations: [
        "Derived by an REA composed workflow.",
        `Fixture analysis provider (fixture 1) procedure_callees: ${caveat}`,
        `Fixture analysis provider (fixture 1) procedure_callees: ${leafCaveat}`,
      ],
      normalized_result: {
        graph: {
          "0": [
            {
              address: "0x1",
              calls: ["0x2"],
              status: "ok",
              relationship_coverage: { status: "complete" },
            },
          ],
          "1": [
            {
              address: "0x2",
              calls: [],
              status: "ok",
              relationship_coverage: { status: "complete" },
            },
          ],
        },
        limitations: [caveat, leafCaveat],
      },
    });
    const evidence = parseEvidence(graph.structuredContent);
    const normalized = JSON.stringify(evidence.normalized_result);
    for (const item of [caveat, leafCaveat]) {
      expect(normalized.split(item)).toHaveLength(2);
    }

    const trace = await client.callTool({
      name: "trace_call_path",
      arguments: { start: "0x1", goal: "0x2", detail: "complete" },
    });
    expect(trace.structuredContent).toMatchObject({
      normalized_result: {
        truncated: false,
        residual_unknowns: [],
        limitations: expect.arrayContaining([expect.stringContaining(caveat)]),
        relationship_coverage: { "0x1": { status: "complete" } },
      },
    });
    const traceEvidence = parseEvidence(trace.structuredContent);
    expect(
      traceEvidence.limitations.filter(
        (item) =>
          item ===
          `Fixture analysis provider (fixture 1) procedure_callees: ${caveat}`,
      ),
    ).toHaveLength(1);
    expect(JSON.stringify(traceEvidence)).not.toContain(leafCaveat);
  });

  it("keeps unclassified legacy caveats on nodes with unknown coverage", async () => {
    const caveat = "This legacy provider does not classify call limitations.";
    const client = await connect({
      execute: async (name, arguments_) => {
        if (name === "procedure_address")
          return relationshipExecution(String(arguments_.procedure));
        if (name !== "procedure_callees")
          throw new Error(`Unexpected operation: ${name}`);
        return relationshipExecution([], [caveat]);
      },
    });

    const graph = await client.callTool({
      name: "get_call_graph",
      arguments: { address: "0x1", direction: "forward" },
    });
    expect(graph.structuredContent).toMatchObject({
      normalized_result: {
        graph: {
          "0": [
            {
              status: "ok",
              relationship_coverage: { status: "unknown" },
              limitations: [caveat],
            },
          ],
        },
        limitations: [caveat],
      },
    });
  });
});

describe("trace_call_path MCP path selection", () => {
  it.each(["forward", "backward"] as const)(
    "selects the first shortest %s path through a diamond with cycles",
    async (direction) => {
      const expanded: string[] = [];
      const related: Readonly<Record<string, readonly string[]>> = {
        "0x1": ["0x3", "0x2", "0x2"],
        "0x2": ["0x1", "0x2", "0x4"],
        "0x3": ["0x4"],
      };
      const client = await connect({
        execute: async (name, arguments_) => {
          if (name === "procedure_address")
            return relationshipExecution(String(arguments_.procedure));
          expect(name).toBe(
            direction === "forward" ? "procedure_callees" : "procedure_callers",
          );
          const address = String(arguments_.procedure);
          expanded.push(address);
          return relationshipExecution(related[address] ?? [], [], {
            status: "complete",
          });
        },
      });
      const trace = await client.callTool({
        name: "trace_call_path",
        arguments: { start: "0x1", goal: "0x4", direction, detail: "complete" },
      });
      expect(trace.isError).not.toBe(true);
      expect(trace.structuredContent).toMatchObject({
        normalized_result: {
          goal_status: "reached",
          traversal_path: ["0x1", "0x2", "0x4"],
          nodes: [
            { address: "0x1", depth: 0 },
            { address: "0x2", depth: 1 },
            { address: "0x3", depth: 1 },
            { address: "0x4", depth: 2 },
          ],
          truncated: false,
          failures: [],
          relationship_coverage: {
            "0x1": { status: "complete" },
            "0x2": { status: "complete" },
          },
        },
      });
      expect(expanded).toEqual(["0x1", "0x2"]);
    },
  );
});

describe("trace_call_path MCP outcome semantics", () => {
  it("reports an unreachable goal as unknown when relationship coverage is partial", async () => {
    const client = await connect({
      execute: async (name, arguments_) => {
        if (name === "procedure_address")
          return relationshipExecution(String(arguments_.procedure));
        if (name !== "procedure_callees")
          throw new Error(`Unexpected operation: ${name}`);
        return relationshipExecution([], [], {
          status: "partial",
          limitations: ["one or more callees may be missing"],
          limited_directions: ["callees"],
        });
      },
    });

    const trace = await client.callTool({
      name: "trace_call_path",
      arguments: { start: "0x1", goal: "0x2", detail: "complete" },
    });
    expect(trace.isError).not.toBe(true);
    expect(trace.structuredContent).toMatchObject({
      normalized_result: {
        goal_status: "unknown",
        truncated: true,
        relationship_coverage: { "0x1": { status: "partial" } },
      },
    });
  });

  it("reports an unreachable goal as unknown when an expansion fails", async () => {
    const client = await connect({
      execute: async (name, arguments_) => {
        if (name === "procedure_address")
          return relationshipExecution(String(arguments_.procedure));
        if (name !== "procedure_callees")
          throw new Error(`Unexpected operation: ${name}`);
        return err(
          new AnalysisCapabilityUnavailableError(
            "fixture",
            name,
            "relationship read unavailable",
          ),
        );
      },
    });

    const trace = await client.callTool({
      name: "trace_call_path",
      arguments: { start: "0x1", goal: "0x2", detail: "complete" },
    });
    expect(trace.isError).not.toBe(true);
    expect(trace.structuredContent).toMatchObject({
      normalized_result: {
        goal_status: "unknown",
        failures: [{ address: "0x1" }],
        truncated: true,
      },
    });
  });

  it("keeps a complete observed traversal distinct from unknown discovery", async () => {
    const client = await connect({
      execute: async (name, arguments_) => {
        if (name === "procedure_address")
          return relationshipExecution(String(arguments_.procedure));
        if (name !== "procedure_callees")
          throw new Error(`Unexpected operation: ${name}`);
        return relationshipExecution([], [], { status: "complete" });
      },
    });

    const trace = await client.callTool({
      name: "trace_call_path",
      arguments: { start: "0x1", goal: "0x2", detail: "complete" },
    });
    expect(trace.isError).not.toBe(true);
    expect(trace.structuredContent).toMatchObject({
      normalized_result: {
        goal_status: "unknown",
        search_scope: {
          discovery: "unknown",
          observed_goal_status: "not_reached",
        },
        truncated: false,
        residual_unknowns: [],
      },
    });
  });

  it("propagates cancellation during expansion without visiting another frontier", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const client = await connect({
      execute: async (name, arguments_, options) => {
        calls.push(name);
        if (name === "procedure_address")
          return relationshipExecution(String(arguments_.procedure));
        if (name !== "procedure_callees")
          throw new Error(`Unexpected operation: ${name}`);
        controller.abort();
        if (options?.signal?.aborted !== true)
          throw new Error("provider request was not cancelled");
        return err(new AnalysisCancelledError(name));
      },
    });

    await expect(
      client.callTool(
        {
          name: "trace_call_path",
          arguments: { start: "0x1", goal: "0x3", detail: "complete" },
        },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining("AbortError"),
    });
    expect(calls).toEqual([
      "procedure_address",
      "procedure_address",
      "procedure_callees",
    ]);
  });
});

describe("trace_call_path MCP agent result budget", () => {
  it("automatically summarizes an oversized trace_call_path result when detail is omitted and retains complete Evidence", async () => {
    const leafAddresses = Array.from(
      { length: 60 },
      (_, index) => `0x${(0x2000 + index * 0x10).toString(16)}`,
    );
    const client = await connectCallPathSession(
      { "0x1000": leafAddresses },
      {
        ...process.env,
        [AGENT_RESULT_BUDGET_ENVIRONMENT]: String(
          MINIMUM_AGENT_RESULT_BUDGET_BYTES,
        ),
      },
    );
    const summarized = await client.callTool({
      name: "trace_call_path",
      arguments: { start: "0x1000", max_nodes: 64 },
    });
    expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
      true,
    );
    const { summary, delivery } = agentBudgetSummaryResultOf(
      evidenceSchema,
    ).parse(summarized.structuredContent);
    expect(delivery).toMatchObject({
      budget_bytes: MINIMUM_AGENT_RESULT_BUDGET_BYTES,
      retained: "session",
    });
    expect(delivery.complete_bytes).toBeGreaterThan(
      MINIMUM_AGENT_RESULT_BUDGET_BYTES,
    );
    expect(parseEvidence(summary)).toMatchObject({
      operation: "inspect_analysis_view",
      normalized_result: {
        kind: "summary",
        parent_operation: "trace_call_path",
        parent_evidence_id: delivery.evidence_id,
        summary: {
          start: "0x1000",
          goal: null,
          direction: "forward",
          goal_status: "not_requested",
          nodes: 61,
          edges: 60,
          traversal_path_length: 0,
          failures: 0,
          nodes_visited: 61,
          unknowns: 0,
          truncated: false,
        },
      },
    });
    const definition = (await client.listTools()).tools.find(
      (tool) => tool.name === "get_evidence_bundle",
    );
    if (definition === undefined)
      throw new Error("Expected get_evidence_bundle");
    const reply = await client.callTool(
      {
        name: "get_evidence_bundle",
        arguments: {
          detail: "records",
          filters: { evidence_id: delivery.evidence_id },
          limit: 1,
        },
      },
      { toolDefinition: withCanonicalOutputSchema(definition) },
    );
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    const output = toolContract("get_evidence_bundle").outputSchema.parse(
      reply.structuredContent,
    );
    const selection = evidenceRecordSelectionSchema.parse(output.result);
    expect(selection.matching_records).toBe(1);
    expect(selection.records).toHaveLength(1);
    expect(selection.next_offset).toBeNull();
    expect(selection.missing_evidence_links).toEqual([]);
    const retained = selection.records[0]!;
    expect(retained.evidence_id).toBe(delivery.evidence_id);
    expect(retained.operation).toBe("trace_call_path");
    expect(retained.normalized_result).toMatchObject({
      start: "0x1000",
      nodes: [
        { address: "0x1000", depth: 0 },
        ...leafAddresses.map((address) => ({ address, depth: 1 })),
      ],
      edges: leafAddresses.map((target_address) => ({
        source_address: "0x1000",
        target_address,
        discovery_depth: 1,
      })),
    });

    const complete = await client.callTool({
      name: "trace_call_path",
      arguments: { start: "0x1000", max_nodes: 64, detail: "complete" },
    });
    expect(complete.isError, JSON.stringify(complete.content)).not.toBe(true);
    expect(complete.structuredContent).toMatchObject({
      operation: "trace_call_path",
      normalized_result: {
        start: "0x1000",
        goal_status: "not_requested",
        edges: expect.arrayContaining([
          expect.objectContaining({
            source_address: "0x1000",
            target_address: leafAddresses[0],
          }),
        ]),
      },
    });
  });
});

describe("enhanced MCP batch cancellation", () => {
  it.each([
    {
      stage: "selector resolution",
      cancelAt: "procedure_address",
      expectedCalls: ["procedure_address:0x1"],
      operation: "procedure_address",
    },
    {
      stage: "entry-label lookup",
      cancelAt: "address_name",
      expectedCalls: [
        "procedure_address:0x1",
        "procedure_address:0x2",
        "address_name:0x1",
      ],
      operation: "address_name",
    },
    {
      stage: "pseudocode read",
      cancelAt: "procedure_pseudo_code",
      expectedCalls: [
        "procedure_address:0x1",
        "procedure_address:0x2",
        "address_name:0x1",
        "address_name:0x2",
        "procedure_pseudo_code:0x1",
      ],
      operation: "procedure_pseudo_code",
    },
  ] as const)(
    "returns typed cancellation from $stage without dispatching a later stage",
    async ({ cancelAt, expectedCalls, operation }) => {
      const calls: string[] = [];
      const signals: boolean[] = [];
      const client = await connect({
        execute: async (name, arguments_, options) => {
          const selector = String(arguments_.procedure ?? arguments_.address);
          calls.push(`${name}:${selector}`);
          signals.push(options?.signal?.aborted ?? false);
          if (name === cancelAt)
            return err(new AnalysisCancelledError(operation));
          if (name === "procedure_address") return ok(selector);
          if (name === "address_name") return ok("fixture_name");
          if (name === "procedure_pseudo_code") return ok("return 0;");
          throw new Error(`Unexpected operation: ${name}`);
        },
      });

      const response = await client.callTool({
        name: "batch_decompile",
        arguments: { addresses: ["0x1", "0x2"] },
      });

      expect(response.isError).toBe(true);
      expect(response.structuredContent).toBeUndefined();
      expect(parseMcpToolError(response)).toMatchObject({
        error: { code: "cancelled", details: { operation } },
      });
      expect(calls).toEqual(expectedCalls);
      expect(signals).toEqual(expectedCalls.map(() => false));
    },
  );
});

it("enforces the batch input budget before provider calls", async () => {
  let calls = 0;
  const client = await connect(
    {
      execute: async () => {
        calls += 1;
        throw new Error("provider must not be called for invalid input");
      },
    },
    {
      // Admit the array plus its object member before schema validation.
      REA_MCP_MAX_INPUT_ELEMENTS: String(MAX_ENHANCED_RECORDS + 2),
    },
  );
  const { tools } = await client.listTools();
  const served = tools.find(({ name }) => name === "batch_decompile");
  if (served === undefined) throw new Error("batch_decompile is not served");

  const addresses = Array.from({ length: MAX_ENHANCED_RECORDS }, () => "0x0");
  const overLimit = { addresses: [...addresses, "0x1"] };
  expect(
    enhancedInputSchemas.batch_decompile.safeParse({ addresses }).success,
  ).toBe(true);
  expect(
    enhancedInputSchemas.batch_decompile.safeParse(overLimit).success,
  ).toBe(false);
  // A batch at the limit passes the served schema; the handler refuses
  // the oversized one whether or not the served schema states the bound.
  const validate = new Ajv2020({
    strict: false,
    validateFormats: false,
  }).compile(served.inputSchema);
  expect(validate({ addresses })).toBe(true);

  const result = await client.callTool({
    name: "batch_decompile",
    arguments: overLimit,
  });

  expect(result.isError).toBe(true);
  expect(parseMcpToolError(result)).toMatchObject({
    error: {
      code: "invalid_request",
      category: "invalid_input",
      details: {
        issues: [
          {
            path: ["addresses"],
            reason: "out_of_range",
            maximum: MAX_ENHANCED_RECORDS,
          },
        ],
      },
    },
  });
  const malformed = await client.callTool({
    name: "batch_decompile",
    arguments: { addresses: "bad" },
  });
  expect(malformed.isError).toBe(true);
  expect(parseMcpToolError(malformed)).toMatchObject({
    error: {
      code: "invalid_request",
      details: {
        issues: [{ path: ["addresses"], reason: "invalid_type" }],
      },
    },
  });
  expect(calls).toBe(0);
});

describe("enhanced MCP batches", () => {
  it("returns every batch item in caller order with its own result", async () => {
    const addresses = Array.from(
      { length: 37 },
      (_, index) => `0x${index.toString(16)}`,
    );
    let active = 0;
    let peakActive = 0;
    const analysis: AnalysisOperationPort = {
      execute: async (name, arguments_) => {
        active++;
        peakActive = Math.max(peakActive, active);
        await new Promise((resolve) => setImmediate(resolve));
        try {
          if (name === "procedure_address")
            return ok(String(arguments_.procedure));
          if (name === "address_name")
            return ok(`name for ${String(arguments_.address)}`);
          if (name !== "procedure_pseudo_code")
            throw new Error(`Unexpected operation: ${name}`);
          return ok(`pseudo for ${String(arguments_.procedure)}`);
        } finally {
          active--;
        }
      },
    };
    const client = await connect(analysis);
    const result = await client.callTool({
      name: "batch_decompile",
      arguments: {
        addresses,
      },
    });
    expect(result.isError).not.toBe(true);
    expect(peakActive).toBe(1);
    expect(active).toBe(0);
    expect(result.structuredContent).toMatchObject({
      normalized_result: {
        items: addresses.map((address) => ({
          address,
          procedure: {
            status: "resolved",
            address,
            name: `name for ${address}`,
          },
          status: "ok",
          pseudocode: `pseudo for ${address}`,
        })),
        total: addresses.length,
        succeeded: addresses.length,
        failed: 0,
      },
    });
  });

  it("returns ordered typed batch failures and rejects empty input", async () => {
    const client = await connect({
      execute: async (name, arguments_) =>
        name === "procedure_address"
          ? ok(String(arguments_.procedure))
          : name === "address_name"
            ? ok(null)
            : arguments_.procedure === "0x2"
              ? err(new AnalysisOutputError("decompile", "failed"))
              : ok("pseudo"),
    });

    const result = await client.callTool({
      name: "batch_decompile",
      arguments: { addresses: ["0x1", "0x2"] },
    });
    const empty = await client.callTool({
      name: "batch_decompile",
      arguments: { addresses: [] },
    });

    expect(result.isError).not.toBe(true);
    expect(jsonResult(result)).toEqual({
      items: [
        {
          address: "0x1",
          procedure: { status: "resolved", address: "0x1", name: null },
          status: "ok",
          pseudocode: "pseudo",
        },
        {
          address: "0x2",
          procedure: { status: "resolved", address: "0x2", name: null },
          status: "error",
          error: {
            code: "unreadable_output",
            category: "execution_failure",
            details: { operation: "decompile", reason: "failed" },
            message: expect.stringMatching(
              /result REA could not read.*repeating the unchanged request.*not expected to succeed/i,
            ),
            retryable: false,
            retry_class: "never",
            remediation: {
              action: expect.stringMatching(
                /result REA could not read.*repeating the unchanged request.*not expected to succeed/i,
              ),
            },
          },
        },
      ],
      total: 2,
      succeeded: 1,
      failed: 1,
    });
    expect(empty.isError).toBe(true);
    expect(jsonResult(empty)).toMatchObject({
      error: {
        code: "invalid_request",
        category: "invalid_input",
      },
    });
  });
});

describe("enhanced MCP batch answers without pseudocode", () => {
  it("keeps each answer without pseudocode distinct and with its own observation's limitations", async () => {
    const standing = "Pseudocode is fixture decompiler output.";
    const answers: Readonly<
      Record<string, { result: unknown; limitations: readonly string[] }>
    > = {
      "0x1": {
        result: "int f(void) { return 1; }",
        limitations: [standing, "0x1 ends in a non-returning call."],
      },
      "0x2": {
        result: null,
        limitations: [standing, "This entry failed in the provider's export."],
      },
      "0x3": { result: null, limitations: [] },
      "0x4": { result: "", limitations: [standing, standing] },
      "0x5": { result: ["not", "text"], limitations: [standing] },
    };
    const client = await connect({
      execute: async (name, arguments_) => {
        if (name === "procedure_address") return ok(arguments_.procedure);
        if (name === "address_name") return ok(null);
        if (name !== "procedure_pseudo_code")
          throw new Error(`Unexpected operation: ${name}`);
        const selector = String(arguments_.procedure);
        if (selector === "0x6")
          return err(
            new AnalysisCapabilityUnavailableError(
              "fixture",
              name,
              "provider failure",
            ),
          );
        const answer = answers[selector];
        if (answer === undefined) throw new Error(`Unexpected ${selector}`);
        return resultOk(
          createAnalysisExecution(
            answer.result,
            createFixtureProviderIdentity(),
            { limitations: answer.limitations },
          ),
        );
      },
    });

    const result = await client.callTool({
      name: "batch_decompile",
      arguments: { addresses: ["0x1", "0x2", "0x3", "0x4", "0x5", "0x6"] },
    });

    expect(result.isError).not.toBe(true);
    const contract = ENHANCED_TOOL_CONTRACTS.find(
      (
        candidate,
      ): candidate is Extract<
        (typeof ENHANCED_TOOL_CONTRACTS)[number],
        { readonly name: "batch_decompile" }
      > => candidate.name === "batch_decompile",
    );
    if (contract === undefined)
      throw new Error("Missing batch_decompile contract");
    const evidence = contract.outputSchema.parse(result.structuredContent);
    expect(evidence.normalized_result).toMatchObject({
      items: [
        // Successful text keeps its own observation's caveats (#8350).
        {
          address: "0x1",
          status: "ok",
          pseudocode: answers["0x1"]?.result,
          limitations: answers["0x1"]?.limitations,
        },
        {
          address: "0x2",
          status: "unavailable",
          reason: "no_pseudocode",
          limitations: answers["0x2"]?.limitations,
        },
        // An unclassified absence has no invented reason or retry policy.
        {
          address: "0x3",
          status: "unavailable",
          reason: "no_pseudocode",
        },
        {
          address: "0x4",
          status: "error",
          error: {
            code: "unreadable_output",
            details: { reason: "provider returned empty pseudocode" },
          },
          limitations: [standing],
        },
        {
          address: "0x5",
          status: "error",
          error: {
            code: "unreadable_output",
            details: { reason: "provider returned non-text pseudocode" },
          },
          limitations: [standing],
        },
        {
          address: "0x6",
          status: "error",
          error: {
            code: "capability_unavailable",
            details: { reason: "provider failure" },
          },
        },
      ],
      total: 6,
      succeeded: 1,
      failed: 5,
    });
    const { items } = batchDecompileResultSchema.parse(
      evidence.normalized_result,
    );
    // A caveat-free null and a typed provider failure carry no item caveats;
    // the batch Evidence aggregates every observation's.
    for (const index of [2, 5])
      expect(items[index]).not.toHaveProperty("limitations");
    expect(evidence.limitations).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/: 0x1 ends in a non-returning call\.$/u),
        expect.stringMatching(
          /: This entry failed in the provider's export\.$/u,
        ),
      ]),
    );
  });
});

describe("enhanced MCP graph cancellation", () => {
  it("returns typed relationship cancellation without expanding queued children", async () => {
    const calls: string[] = [];
    const signals: boolean[] = [];
    const client = await connect({
      execute: async (name, arguments_, options) => {
        const selector = String(arguments_.procedure ?? arguments_.address);
        calls.push(`${name}:${selector}`);
        signals.push(options?.signal?.aborted ?? false);
        if (name === "procedure_address") return relationshipExecution("0x1");
        if (name !== "procedure_callees")
          throw new Error(`Unexpected operation: ${name}`);
        if (selector === "0x1") return relationshipExecution(["0x2", "0x3"]);
        if (selector === "0x2") return err(new AnalysisCancelledError(name));
        throw new Error("queued child 0x3 must not be expanded");
      },
    });

    const response = await client.callTool({
      name: "get_call_graph",
      arguments: { address: "0x1", direction: "forward" },
    });

    expect(response.isError).toBe(true);
    expect(response.structuredContent).toBeUndefined();
    expect(parseMcpToolError(response)).toMatchObject({
      error: { code: "cancelled", details: { operation: "procedure_callees" } },
    });
    expect(calls).toEqual([
      "procedure_address:0x1",
      "procedure_callees:0x1",
      "procedure_callees:0x2",
    ]);
    expect(signals).toEqual([false, false, false]);
  });

  it("keeps ordinary provider failures as partial nodes and continues queued work", async () => {
    const calls: string[] = [];
    const client = await connect({
      execute: async (name, arguments_) => {
        const selector = String(arguments_.procedure ?? arguments_.address);
        calls.push(`${name}:${selector}`);
        if (name === "procedure_address") return relationshipExecution("0x1");
        if (name !== "procedure_callees")
          throw new Error(`Unexpected operation: ${name}`);
        if (selector === "0x1") return relationshipExecution(["0x2", "0x3"]);
        if (selector === "0x2")
          return err(new AnalysisOutputError(name, "ordinary fixture failure"));
        return relationshipExecution([]);
      },
    });

    const response = await client.callTool({
      name: "get_call_graph",
      arguments: { address: "0x1", direction: "forward" },
    });

    expect(response.isError).not.toBe(true);
    expect(jsonResult(response)).toMatchObject({
      graph: {
        "1": [
          {
            address: "0x2",
            status: "error",
            error: { code: "unreadable_output" },
          },
          { address: "0x3", status: "ok", calls: [] },
        ],
      },
    });
    expect(calls).toEqual([
      "procedure_address:0x1",
      "procedure_callees:0x1",
      "procedure_callees:0x2",
      "procedure_callees:0x3",
    ]);
  });
});

describe("batch procedure identity", () => {
  it("keeps selectors separate from canonical entries and preserves partial identity failures", async () => {
    const client = await connect({
      execute: async (operation, input) => {
        if (operation === "procedure_address") {
          if (input.procedure === "unknown")
            return err(
              new AnalysisCapabilityUnavailableError(
                "fixture",
                operation,
                "identity unavailable",
              ),
            );
          if (input.procedure === "malformed") return ok({ address: "0x1000" });
          return ok(
            input.procedure === "external" ? "EXTERNAL:00000001" : "0x1000",
          );
        }
        if (operation === "address_name") {
          return input.address === "EXTERNAL:00000001"
            ? err(new AnalysisOutputError(operation, "label lookup failed"))
            : ok("observed_name");
        }
        return input.procedure === "missing"
          ? err(new AnalysisOutputError(operation, "no containing procedure"))
          : ok(
              `pseudocode label is deliberately unrelated: ${String(input.procedure)}`,
            );
      },
    });
    const selectors = [
      "0x1000",
      "0x1004",
      "alias",
      "external",
      "unknown",
      "malformed",
    ];
    const result = await client.callTool({
      name: "batch_decompile",
      arguments: { addresses: selectors },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      normalized_result: {
        items: [
          ...selectors.slice(0, 3).map((address) => ({
            address,
            procedure: {
              status: "resolved",
              address: "0x1000",
              name: "observed_name",
            },
            pseudocode: "pseudocode label is deliberately unrelated: 0x1000",
          })),
          {
            address: "external",
            procedure: {
              status: "resolved",
              address: "EXTERNAL:00000001",
              name: null,
              name_error: { code: "unreadable_output" },
            },
          },
          {
            address: "unknown",
            status: "ok",
            procedure: {
              status: "unknown",
              error: { code: "capability_unavailable" },
            },
          },
          {
            address: "malformed",
            status: "ok",
            procedure: {
              status: "unknown",
              error: { code: "unreadable_output" },
            },
          },
        ],
        total: 6,
        succeeded: 6,
        failed: 0,
      },
    });
  });
});

describe("trace_call_path default delivery", () => {
  it.each([{}, { goal: "0x3" }])(
    "retains a small unbounded graph with options %j",
    async (options) => {
      const client = await connectCallPathSession({
        "0x1": ["0x2"],
        "0x2": ["0x3"],
      });
      const reply = await client.callTool({
        name: "trace_call_path",
        arguments: { start: "0x1", ...options },
      });
      expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
      expect(reply.structuredContent).not.toHaveProperty("delivery");
      const summary = parseEvidence(reply.structuredContent);
      expect(summary).toMatchObject({
        operation: "inspect_analysis_view",
        normalized_result: {
          kind: "summary",
          parent_operation: "trace_call_path",
          summary: { nodes: 3, edges: 2 },
        },
      });
      const parentId = (
        summary.normalized_result as { parent_evidence_id: string }
      ).parent_evidence_id;
      const parent = await client.callTool({
        name: "get_evidence_bundle",
        arguments: {
          detail: "records",
          filters: { evidence_id: parentId },
          limit: 1,
        },
      });
      expect(parent.isError, JSON.stringify(parent)).not.toBe(true);
      const output = toolContract("get_evidence_bundle").outputSchema.parse(
        parent.structuredContent,
      );
      const selection = evidenceRecordSelectionSchema.parse(output.result);
      expect(selection.records).toHaveLength(1);
      expect(selection.records[0]).toMatchObject({
        evidence_id: parentId,
        operation: "trace_call_path",
        normalized_result: {
          nodes: [{ address: "0x1" }, { address: "0x2" }, { address: "0x3" }],
          edges: [
            { source_address: "0x1", target_address: "0x2" },
            { source_address: "0x2", target_address: "0x3" },
          ],
          traversal_path: "goal" in options ? ["0x1", "0x2", "0x3"] : [],
        },
      });
      for (const bounds of [
        { max_depth: 0 },
        { max_nodes: 1 },
        { detail: "complete" },
      ]) {
        const complete = await client.callTool({
          name: "trace_call_path",
          arguments: { start: "0x1", ...bounds },
        });
        expect(complete.isError, JSON.stringify(complete)).not.toBe(true);
        expect(complete.structuredContent).toMatchObject({
          operation: "trace_call_path",
        });
      }
    },
  );
});

it("refuses an unbounded default summary before a fixed provider runs without retention", async () => {
  let calls = 0;
  const client = await connect({
    execute: async () => {
      calls += 1;
      return relationshipExecution([]);
    },
  });
  const reply = await client.callTool({
    name: "trace_call_path",
    arguments: { start: "0x1" },
  });
  expect(reply.isError).toBe(true);
  expect(JSON.stringify(reply)).toContain("detail complete");
  expect(calls).toBe(0);
});

it("withholds an oversized default summary while retaining the complete MCP parent", async () => {
  const limitations = Array.from(
    { length: 20 },
    (_, index) => String(index) + ":" + "c".repeat(220),
  );
  const client = await connectCallPathSession(
    { "0x1": [] },
    { ...process.env, [AGENT_RESULT_BUDGET_ENVIRONMENT]: "4096" },
    limitations,
  );
  const response = await client.callTool({
    name: "trace_call_path",
    arguments: { start: "0x1" },
  });
  const { error } = parseMcpToolError(response);
  expect(Buffer.byteLength(JSON.stringify({ error }))).toBeLessThanOrEqual(
    4096,
  );
  expect(error.code).toBe("resource_constraint");
  const { agent_budget: delivery } = z
    .object({
      agent_budget: z.object({ evidence_id: z.string(), note: z.string() }),
    })
    .parse(error.details?.reported_limits);
  expect(delivery.note).toContain("selected summary response");
  const reply = await client.callTool({
    name: "get_evidence_bundle",
    arguments: {
      detail: "records",
      filters: { evidence_id: delivery.evidence_id },
      limit: 1,
    },
  });
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  const result = toolContract("get_evidence_bundle").outputSchema.parse(
    reply.structuredContent,
  );
  const selection = evidenceRecordSelectionSchema.parse(result.result);
  expect(selection.records).toHaveLength(1);
  expect(selection.records[0]?.operation).toBe("trace_call_path");
  expect(JSON.stringify(selection.records[0])).toContain(limitations[19]);
});
