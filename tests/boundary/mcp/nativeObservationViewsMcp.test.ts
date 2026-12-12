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
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { inspectAnalysisViewInputSchema } from "../../../src/domain/analysisView/analysisViewRequest.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { nativeCallGraphSchema } from "../../../src/domain/native/nativeCallGraph.js";
import { NATIVE_PRIMITIVE_OBSERVATION_OPERATIONS } from "../../../src/domain/native/nativeObservation.js";
import { connectGhidraMcp } from "./ghidraMcpHarness.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { applyCompleteEvidenceByDefault } from "../../support/completeEvidenceByDefault.js";

const validation = createMcpSchemaValidation();
afterAll(() => validation.clear());

it("delivers native primitive and graph summaries with exact retained parents and SDK-validated context pages", async () => {
  const harness = await connectGhidraMcp("native-observation-views");
  try {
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
  } finally {
    await harness.close();
  }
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
  // Exercise the real delivery/SDK path with a small injected response budget.
  const server = createServer(
    { kind: "session", session },
    { delivery: createToolResultDelivery(32 * 1024) },
  );
  // Each observation asks for complete Evidence, which overflows the 32 KiB
  // transport and returns a paging continuation.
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

it.each(["ordinary", "oversized-singleton"] as const)(
  "preserves native-observation and native-context rows across %s byte-bounded MCP pages",
  async (mode) => {
    const specs =
      mode === "ordinary"
        ? Array.from({ length: 16 }, (_, idx) => ({
            address: `0x${(0x2000 + idx * 0x10).toString(16)}`,
            callee: `0x${String(idx)}_${"a".repeat(45_000)}`,
            note: `note_${String(idx)}_${"b".repeat(45_000)}`,
            evLim: `elim_${String(idx)}_${"e".repeat(90_000)}`,
            resLim: `rlim_${String(idx)}_${"r".repeat(90_000)}`,
          }))
        : [
            {
              address: "0x2000",
              callee: "0xhead",
              note: "n_head",
              evLim: "el_head",
              resLim: "rl_head",
            },
            {
              address: "0x2010",
              callee: `0xbig_${"x".repeat(1_200_000)}`,
              note: `n_big_${"z".repeat(100)}`,
              evLim: `el_big_${"y".repeat(1_200_000)}`,
              resLim: `rl_big_${"w".repeat(1_200_000)}`,
            },
            {
              address: "0x2020",
              callee: "0xtail",
              note: "n_tail",
              evLim: "el_tail",
              resLim: "rl_tail",
            },
          ];
    const graph = nativeCallGraphSchema.parse({
      graph: {
        "0": specs.map((spec) => ({
          address: spec.address,
          status: "ok" as const,
          calls: [spec.callee],
          relationship_coverage: { status: "complete" as const },
          limitations: [spec.note],
        })),
      },
      limitations: specs.map((spec) => spec.resLim),
    });
    const parent = createEvidence(
      { kind: "unknown", reason: "not-observed" },
      { id: "nobs-mcp-test", name: "Native Obs MCP", version: "1" },
      {
        predicateType: "rea.analysis",
        operation: "get_call_graph",
        parameters: { address: "0x2000" },
        result: graph,
        limitations: specs.map((spec) => spec.evLim),
      },
    );
    const session = createTestBinarySession(() => {
      throw new Error("selected views must not start a live provider");
    });
    const server = createServer({ kind: "session", session });
    const client = new Client(
      { name: "nobs-byte-budget", version: "1" },
      { jsonSchemaValidator: validation },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      expect(session.recordEvidence(parent).ok).toBe(true);
      const source = {
        kind: "retained-evidence",
        evidence_id: parent.evidence_id,
      };

      const summaryReply = await client.callTool({
        name: "inspect_analysis_view",
        arguments: { source, view: { kind: "summary" } },
      });
      expect(summaryReply.isError, JSON.stringify(summaryReply)).not.toBe(true);
      const summaryPage = analysisViewResultSchema.parse(
        parseEvidence(summaryReply.structuredContent).normalized_result,
      );
      if (
        summaryPage.kind !== "summary" ||
        summaryPage.parent_operation !== "get_call_graph"
      )
        throw new Error("Expected get_call_graph summary");
      const summaryBytes = Buffer.byteLength(JSON.stringify(summaryPage));
      if (mode === "ordinary")
        expect(summaryBytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
      expect(summaryPage.summary.observations).toBe(specs.length);
      expect(summaryPage.coverage.total).toBe(specs.length);
      expect(summaryPage.coverage.examined).toBe(summaryPage.items.rows.length);
      expect(summaryPage.items.rows.length).toBeGreaterThan(0);
      expect(summaryPage.items.rows.length).toBeLessThan(specs.length);
      expect(summaryPage.coverage.next_offset).toBe(
        mode === "oversized-singleton" ? 1 : summaryPage.items.rows.length,
      );
      expect(
        summaryPage.items.rows.map((row) => {
          if (row.status !== "ok") throw new Error("Expected ok graph row");
          return {
            address: row.address,
            calls: row.calls,
            note: summaryPage.items.messages[row.limitation_ids![0]!]!,
          };
        }),
      ).toEqual(
        specs.slice(0, summaryPage.items.rows.length).map((spec) => ({
          address: spec.address,
          calls: [spec.callee],
          note: spec.note,
        })),
      );

      const obsRows: Array<{
        address: string;
        calls: readonly string[];
        note: string;
      }> = [];
      const obsOffsets: Array<number | null> = [];
      const obsBytes: number[] = [];
      const obsSizes: number[] = [];
      let obsNext: number | null = 0;
      while (obsNext !== null) {
        const reply = await client.callTool({
          name: "inspect_analysis_view",
          arguments: {
            source,
            view: { kind: "native-observation", offset: obsNext, limit: 64 },
          },
        });
        expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
        const page = analysisViewResultSchema.parse(
          parseEvidence(reply.structuredContent).normalized_result,
        );
        if (
          page.kind !== "native-observation" ||
          page.parent_operation !== "get_call_graph"
        )
          throw new Error("Expected get_call_graph native-observation page");
        const bytes = Buffer.byteLength(JSON.stringify(page));
        if (mode === "ordinary")
          expect(bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
        expect(page.coverage.total).toBe(specs.length);
        expect(page.items.rows.length).toBeGreaterThan(0);
        for (const row of page.items.rows) {
          if (row.status !== "ok") throw new Error("Expected ok graph row");
          obsRows.push({
            address: row.address,
            calls: row.calls,
            note: page.items.messages[row.limitation_ids![0]!]!,
          });
        }
        obsBytes.push(bytes);
        obsSizes.push(page.items.rows.length);
        obsNext = page.coverage.next_offset;
        obsOffsets.push(obsNext);
        expect(obsOffsets.length).toBeLessThanOrEqual(specs.length);
      }
      if (mode === "oversized-singleton") {
        expect(obsOffsets).toEqual([1, 2, null]);
        expect(obsSizes).toEqual([1, 1, 1]);
        expect(obsBytes[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
        expect(obsBytes[0]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
        expect(obsBytes[2]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
      } else {
        expect(obsOffsets.length).toBeGreaterThan(1);
      }
      expect(obsRows).toEqual(
        specs.map((spec) => ({
          address: spec.address,
          calls: [spec.callee],
          note: spec.note,
        })),
      );

      for (const facet of ["limitations", "result-limitations"] as const) {
        const expectedTexts = specs.map((spec) =>
          facet === "limitations" ? spec.evLim : spec.resLim,
        );
        const texts: Array<{ source_index: number; text: string }> = [];
        const offsets: Array<number | null> = [];
        const bytesList: number[] = [];
        const sizes: number[] = [];
        let next: number | null = 0;
        while (next !== null) {
          const reply = await client.callTool({
            name: "inspect_analysis_view",
            arguments: {
              source,
              view: {
                kind: "native-context",
                facet,
                offset: next,
                limit: 64,
              },
            },
          });
          expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
          const page = analysisViewResultSchema.parse(
            parseEvidence(reply.structuredContent).normalized_result,
          );
          if (
            page.kind !== "native-context" ||
            (page.items.type !== "limitations" &&
              page.items.type !== "result-limitations") ||
            page.items.rows === null ||
            page.coverage === null
          )
            throw new Error(`Expected native-context ${facet} page`);
          const bytes = Buffer.byteLength(JSON.stringify(page));
          if (mode === "ordinary")
            expect(bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
          expect(page.coverage.total).toBe(expectedTexts.length);
          expect(page.items.rows.length).toBeGreaterThan(0);
          texts.push(...page.items.rows);
          bytesList.push(bytes);
          sizes.push(page.items.rows.length);
          next = page.coverage.next_offset;
          offsets.push(next);
          expect(offsets.length).toBeLessThanOrEqual(expectedTexts.length);
        }
        if (mode === "oversized-singleton") {
          expect(offsets).toEqual([1, 2, null]);
          expect(sizes).toEqual([1, 1, 1]);
          expect(bytesList[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
          expect(bytesList[0]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
          expect(bytesList[2]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
        } else {
          expect(offsets.length).toBeGreaterThan(1);
        }
        expect(texts).toEqual(
          expectedTexts.map((text, source_index) => ({ source_index, text })),
        );
      }
    } finally {
      await Promise.all([client.close(), server.close()]);
      const closed = await session.close();
      if (!closed.ok) throw closed.error;
    }
  },
);
