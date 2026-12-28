import { withCanonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createAnalysisExecution } from "../../../src/ports/AnalysisProvider.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createServer } from "../../../src/server/createServer.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { ok } from "../../../src/domain/result.js";
import { z } from "zod";
import { afterAll, expect, it } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { inspectAnalysisViewInputSchema } from "../../../src/domain/analysisView/analysisViewRequest.js";
import {
  analysisViewResultSchema,
  type AnalysisViewResult,
} from "../../../src/domain/analysisView/analysisViewResult.js";
import { nativeCallGraphSchema } from "../../../src/domain/native/nativeCallGraph.js";
import { NATIVE_PRIMITIVE_OBSERVATION_OPERATIONS } from "../../../src/domain/native/nativeOperations.js";
import { connectGhidraMcp } from "./ghidraMcpHarness.js";
import {
  connectRetainedView,
  readViewPages,
} from "../../support/mcp/retainedViewPages.js";
import { PAGED_TEXTS } from "../../support/viewPages.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { applyCompleteEvidenceByDefault } from "../../support/completeEvidenceByDefault.js";

const validation = createMcpSchemaValidation();
afterAll(() => validation.clear());

it("delivers native primitive and graph summaries with exact retained parents and SDK-validated context pages", async () => {
  const harness = closedAfterTest(
    await connectGhidraMcp("native-observation-views"),
  );
  const definitions = new Map(
    (await harness.mcp.listTools()).tools.map((tool) => [tool.name, tool]),
  );
  const call = async (name: string, input: Record<string, unknown>) => {
    const tool = definitions.get(name);
    if (tool === undefined) throw new Error("Missing named contract");
    const result = await harness.mcp.callTool(
      { name, arguments: input },
      { toolDefinition: withCanonicalOutputSchema(tool) },
    );
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return parseEvidence(result.structuredContent);
  };
  const viewSchemas = await advertisedMcpToolSchemas(
    harness.mcp,
    "inspect_analysis_view",
    validation.assertions,
  );
  for (const operation of [
    ...NATIVE_PRIMITIVE_OBSERVATION_OPERATIONS,
    "get_call_graph",
  ] as const) {
    const input =
      operation === "get_call_graph"
        ? { address: "fixture_main" }
        : operation === "resolve_containing_procedure"
          ? { address: "0x401001" }
          : { procedure: "fixture_main" };
    const complete = await call(operation, input);
    const summary = await call(operation, { ...input, detail: "summary" });
    expect(complete.operation).toBe(operation);
    expect(complete.parameters).not.toHaveProperty("detail");
    expect(summary.normalized_result).toMatchObject({
      kind: "summary",
      parent_operation: operation,
      parent_evidence_id: complete.evidence_id,
      source_parameters: complete.parameters,
      source_provider: complete.provider,
    });
    expect(harness.session.evidenceById(complete.evidence_id)).toEqual(
      complete,
    );
    const calls = harness.calls.length;
    const source = {
      kind: "retained-evidence",
      evidence_id: complete.evidence_id,
    };
    const page = await call("inspect_analysis_view", {
      source,
      view: { kind: "native-observation", offset: 0, limit: 1 },
    });
    const parsed = analysisViewResultSchema.parse(page.normalized_result);
    expect(parsed).toMatchObject({
      kind: "native-observation",
      parent_evidence_id: complete.evidence_id,
    });
    for (const facet of [
      "overview",
      "analysis-profile",
      "limitations",
      "result-limitations",
    ]) {
      const context = await call("inspect_analysis_view", {
        source,
        view: { kind: "native-context", facet, offset: 0, limit: 1 },
      });
      expect(context.relationship_coverage).toEqual(
        complete.relationship_coverage,
      );
      expect(context.normalized_result).toMatchObject({
        kind: "native-context",
        facet,
        parent_evidence_id: complete.evidence_id,
      });
    }
    expect(harness.calls).toHaveLength(calls);
    const invalid = {
      source,
      view: { kind: "native-context", facet: "unknown" },
    };
    expect(inspectAnalysisViewInputSchema.safeParse(invalid).success).toBe(
      false,
    );
    const rejected = await harness.mcp.callTool(
      { name: "inspect_analysis_view", arguments: invalid },
      { toolDefinition: viewSchemas.toolDefinition },
    );
    expect(rejected.isError).toBe(true);
  }
  const references = await call("xrefs", { address: "0x401000" });
  const source = {
    kind: "retained-evidence",
    evidence_id: references.evidence_id,
  };
  const before = harness.calls.length;
  const page = await call("inspect_analysis_view", {
    source,
    view: { kind: "native-observation", offset: 0, limit: 1 },
  });
  expect(page.normalized_result).toMatchObject({
    parent_evidence_id: references.evidence_id,
    parent_operation: "xrefs",
    items: {
      type: "addresses",
      rows: [{ source_index: 0, address: "0x401001" }],
    },
    coverage: { total: 1, exhausted: true },
  });
  expect(
    analysisViewResultSchema.parse(page.normalized_result).unknowns,
  ).toEqual(
    expect.arrayContaining([
      expect.stringMatching(
        /source addresses only.*reference kinds or provenance.*complete parent Evidence/iu,
      ),
    ]),
  );
  const caveats = await call("inspect_analysis_view", {
    source,
    view: { kind: "native-context", facet: "limitations" },
  });
  expect(caveats.normalized_result).toMatchObject({
    parent_operation: "xrefs",
  });
  expect(harness.calls).toHaveLength(before);
});

it("follows native overflow continuations through MCP without repeating provider work", async () => {
  let reads = 0;
  const provider = { id: "fixture", name: "Fixture", version: "1" };
  const session = createTestBinarySession(() => ({
    execute: async (operation) => {
      reads++;
      return ok(
        createAnalysisExecution(
          operation === "procedure_address"
            ? "0x1000"
            : operation === "resolve_containing_procedure"
              ? {
                  query_address: "0x9999",
                  found: false,
                  procedure: null,
                  reason: "not_in_procedure",
                }
              : [],
          provider,
          {
            limitations: ["Capacity fixture ".repeat(1500)],
            relationshipCoverage: {
              status: "partial",
              limitations: ["Indirect edges unknown"],
              limited_directions: ["callees"],
              discovery: {
                callees: {
                  status: "partial",
                  reason: "Body was classified as data.",
                },
              },
            },
          },
        ),
      );
    },
    close: async () => ok(null),
  }));
  const server = createServer(
    { kind: "session", session },
    { delivery: createToolResultDelivery(32 * 1024) },
  );
  const client = applyCompleteEvidenceByDefault(
    new Client(
      {
        name: "native-observation-capacity",
        version: "1",
      },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    ),
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const opened = await client.callTool({
      name: "open_binary",
      arguments: { path: process.execPath },
    });
    expect(opened.isError).not.toBe(true);
    for (const name of [
      ...NATIVE_PRIMITIVE_OBSERVATION_OPERATIONS,
      "get_call_graph",
      "xrefs",
    ] as const) {
      const input =
        name === "get_call_graph" ||
        name === "resolve_containing_procedure" ||
        name === "xrefs"
          ? { address: "0x1000" }
          : { procedure: "fixture_main" };
      const complete = await client.callTool({ name, arguments: input });
      const error = parseMcpToolError(complete).error;
      expect(error.code).toBe("resource_constraint");
      const continuation = z
        .object({
          reported_limits: z.object({
            continuation: z.object({
              name: z.literal("inspect_analysis_view"),
              arguments: inspectAnalysisViewInputSchema,
            }),
          }),
        })
        .parse(error.details).reported_limits.continuation;
      expect(continuation.arguments.view.kind).toBe("native-observation");
      const before = reads;
      const page = await client.callTool(continuation);
      expect(page.isError, JSON.stringify(page.content)).not.toBe(true);
      const evidence = parseEvidence(page.structuredContent);
      expect(evidence.normalized_result).toMatchObject({
        kind: "native-observation",
        parent_operation: name,
      });
      if (name === "get_call_graph")
        expect(evidence.normalized_result).toMatchObject({
          items: {
            type: "graph-nodes",
            rows: [
              {
                relationship_coverage: {
                  discovery: {
                    callees: {
                      status: "partial",
                      reason: "Body was classified as data.",
                    },
                  },
                },
              },
            ],
          },
        });
      expect(reads).toBe(before);
    }
  } finally {
    await Promise.all([client.close(), server.close()]);
    const closed = await session.close();
    if (!closed.ok) throw closed.error;
  }
});

it("keeps every native observation and limitation across byte-bounded MCP pages", async () => {
  const rows = PAGED_TEXTS.map((text, index) => ({
    address: `0x${(0x2000 + index * 0x10).toString(16)}`,
    calls: [`0x${text}`],
    note: `note_${text}`,
  }));
  const limitations = {
    limitations: PAGED_TEXTS.map((text) => `evidence_${text}`),
    "result-limitations": PAGED_TEXTS.map((text) => `result_${text}`),
  };
  const parent = createEvidence(
    { kind: "unknown", reason: "not-observed" },
    { id: "native-observation-pages", name: "Native graph", version: "1" },
    {
      predicateType: "rea.analysis",
      operation: "get_call_graph",
      parameters: { address: "0x2000" },
      result: nativeCallGraphSchema.parse({
        graph: {
          "0": rows.map(({ note, ...row }) => ({
            ...row,
            status: "ok",
            relationship_coverage: { status: "complete" },
            limitations: [note],
          })),
        },
        limitations: limitations["result-limitations"],
      }),
      limitations: limitations.limitations,
    },
  );
  const { client } = await connectRetainedView(parent, validation);
  const graphRows = (page: AnalysisViewResult) => {
    if (
      (page.kind !== "summary" && page.kind !== "native-observation") ||
      page.parent_operation !== "get_call_graph"
    )
      throw new Error("Expected call graph rows");
    const { messages } = page.items;
    return page.items.rows.map((row) => {
      if (row.status !== "ok") throw new Error("Expected an ok graph row");
      return {
        address: row.address,
        calls: row.calls,
        note: messages[row.limitation_ids![0]!],
      };
    });
  };

  const reply = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "summary" },
    },
  });
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  const summary = analysisViewResultSchema.parse(
    parseEvidence(reply.structuredContent).normalized_result,
  );
  expect(summary).toMatchObject({
    summary: { observations: rows.length },
    coverage: { total: rows.length, examined: 1, next_offset: 1 },
  });
  expect(graphRows(summary)).toEqual(rows.slice(0, 1));

  expect(
    await readViewPages(
      client,
      parent,
      { kind: "native-observation" },
      graphRows,
    ),
  ).toEqual(rows);
  for (const facet of ["limitations", "result-limitations"] as const)
    expect(
      await readViewPages(
        client,
        parent,
        { kind: "native-context", facet },
        ({ items }): readonly unknown[] => {
          if (items.type !== facet || items.rows === null)
            throw new Error(`Expected ${facet}`);
          return items.rows;
        },
      ),
    ).toEqual(
      limitations[facet].map((text, source_index) => ({ source_index, text })),
    );
});
