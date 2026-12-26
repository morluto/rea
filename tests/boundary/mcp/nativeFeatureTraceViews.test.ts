import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { z } from "zod";
import { BinarySession } from "../../../src/application/binary/BinarySession.js";
import { AnalysisProviderRegistry } from "../../../src/application/binary/AnalysisProviderRegistry.js";
import { SessionProviderRouter } from "../../../src/application/binary/SessionProviderRouter.js";
import { InvestigationRecords } from "../../../src/application/investigation/InvestigationRecords.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { ok } from "../../../src/domain/result.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { inspectAnalysisViewInputSchema } from "../../../src/domain/analysisView/analysisViewRequest.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { minimalElfImage } from "../../fixtures/nativeHeaders.js";
import { noStringInteriorReferences } from "../../fixtures/noStringInteriorReferences.js";
import { fakeGhidraStringItem } from "../../fixtures/fakeGhidraReplies.mjs";
import { connectGhidraMcp } from "./ghidraMcpHarness.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import {
  connectRetainedFacts,
  createApplicationMcpHarness,
} from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../fixtures/temporaryDirectory.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";

const traceFixture = () => ({
  query: "goal",
  search_mode: "literal" as const,
  matches: [{ type: "procedure" as const, address: "0x1000", value: "goal" }],
  references: ["0x1010", "0x1020", "0x1010"].map((source_address) => ({
    target_address: "0x1000",
    source_address,
    containing_procedure: {
      query_address: source_address,
      status: "unavailable" as const,
      provider_id: "kuna",
      reason: "unsupported",
    },
  })),
  truncated: true,
  residual_unknowns: ["0x1010 owner unknown", "0x1020 owner unknown"],
});

const recoverTrace = async (
  value: string,
  sources: string[],
  query = "goal",
) => {
  const targetPath = await createTestTempFile(
    "rea-native-trace-overflow-",
    "target.elf",
    minimalElfImage(),
  );
  const { mcp, calls, close } = await connectGhidraMcp(
    "retained-trace-overflow",
    async (operation, input) => {
      switch (operation) {
        case "search_strings":
          return ok([fakeGhidraStringItem("0x1000", value)]);
        case "search_procedures":
          return ok([]);
        case "xrefs":
          return ok(sources);
        case "resolve_containing_procedure":
          return ok({
            query_address: z.string().parse(input.address),
            found: false,
            procedure: null,
            reason: "not_in_procedure",
          });
        case "procedure_references":
          return ok({
            value: noStringInteriorReferences(
              z.string().parse(input.procedure),
              z.number().parse(input.size),
            ),
            limitations: [],
          });
        default:
          throw new Error(`Unexpected call: ${operation}`);
      }
    },
    { targetPath, delivery: createToolResultDelivery(128 * 1024) },
  );
  onTestFinished(close);
  const reply = await mcp.callTool({
    name: "trace_feature",
    arguments: { query, case_sensitive: true, detail: "complete" },
  });
  const { error } = parseMcpToolError(reply);
  expect(error.code).toBe("resource_constraint");
  const { reported_limits: limits } = z
    .object({
      reported_limits: z.object({
        boundary: z.literal("mcp-response"),
        evidence_id: z.string(),
        continuation: z.object({
          name: z.literal("inspect_analysis_view"),
          arguments: inspectAnalysisViewInputSchema,
        }),
      }),
    })
    .parse(error.details);
  const { continuation } = limits;
  expect(continuation.arguments.source).toEqual({
    kind: "retained-evidence",
    evidence_id: limits.evidence_id,
  });
  const before = calls.length;
  const retained = await mcp.callTool(continuation);
  expect(retained.isError).not.toBe(true);
  const page = analysisViewResultSchema.parse(
    parseEvidence(retained.structuredContent).normalized_result,
  );
  expect(page.parent_evidence_id).toBe(limits.evidence_id);
  expect(calls).toHaveLength(before);
  return page;
};

it("recovers an oversized native trace through the retained matches without repeating analysis", async () => {
  const sources = Array.from(
    { length: 512 },
    (_, i) => `0x${(0x4000 + i).toString(16)}`,
  );
  expect(await recoverTrace("goal", sources)).toMatchObject({
    kind: "native-feature-trace",
    summary: {
      matches: 1,
      references: sources.length,
      unknowns: 0,
      truncated: false,
    },
    coverage: { total: 1, exhausted: true, next_offset: null },
    items: {
      collection: "matches",
      rows: [
        {
          source_index: 0,
          value: { type: "string", address: "0x1000", value: "goal" },
        },
      ],
    },
  });
});

it("returns the retained summary when the first match alone exceeds a view page", async () => {
  const value = "goal" + "Δ".repeat(ANALYSIS_VIEW_PAGE_BYTES / 2);
  expect(await recoverTrace(value, [])).toMatchObject({
    kind: "summary",
    summary: { matches: 1, references: 0, unknowns: 0, truncated: false },
  });
});

it("uses the full page envelope to choose a summary for a near-limit match", async () => {
  const trace = traceFixture();
  const parent = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture " + "x".repeat(512), version: "1" },
    {
      operation: "trace_feature",
      parameters: { query: trace.query },
      result: {
        ...trace,
        matches: [
          {
            ...trace.matches[0]!,
            value: "x".repeat(ANALYSIS_VIEW_PAGE_BYTES - 320),
          },
        ],
      },
      confidence: "derived",
    },
  );
  const reply = await createToolResultDelivery(128 * 1024).toEvidenceToolResult(
    parent,
    toolContract("trace_feature"),
    new InvestigationRecords().recordEvidence(parent),
  );
  expect(parseMcpToolError(reply).error.details).toMatchObject({
    reported_limits: {
      continuation: {
        arguments: { view: { kind: "summary" } },
      },
    },
  });
});

it("keeps a storage-free continuation when the retained match page cannot be saved", async () => {
  const parent = createEvidence(
    unknownTarget("not-observed"),
    { id: "rea-workflow", name: "REA workflow", version: "1" },
    {
      operation: "trace_feature",
      parameters: { query: "goal" },
      result: { ...traceFixture(), residual_unknowns: ["x".repeat(200_000)] },
      confidence: "derived",
    },
  );
  const probe = new InvestigationRecords();
  expect(probe.recordEvidence(parent).ok).toBe(true);
  const records = new InvestigationRecords({
    maximumRepresentationBytes: probe.statistics().retainedRepresentationBytes,
  });
  const session = new BinarySession(
    SessionProviderRouter.selectable(new AnalysisProviderRegistry([]), []),
    records,
  );
  const delivery = createToolResultDelivery(128 * 1024);
  const harness = await createApplicationMcpHarness({
    session,
    testDelivery: "budgeted",
    serverOptions: { delivery, environment: {} },
  });
  onTestFinished(harness.close);
  const recorded = session.recordEvidence(parent);
  expect(recorded.ok).toBe(true);
  const before = records.statistics();
  const reply = await delivery.toEvidenceToolResult(
    parent,
    toolContract("trace_feature"),
    recorded,
  );
  const continuation = z.object({
    name: z.literal("inspect_analysis_view"),
    arguments: inspectAnalysisViewInputSchema,
  });
  const { continuation: next, fallback_continuation: fallback } = z
    .object({ continuation, fallback_continuation: continuation })
    .parse(
      z
        .object({ reported_limits: z.unknown() })
        .parse(parseMcpToolError(reply).error.details).reported_limits,
    );
  expect(next.arguments.view.kind).toBe("native-feature-trace");
  expect(fallback.arguments).toMatchObject({
    source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
    view: { kind: "evidence-json", offset: 0 },
    retain_page: false,
  });
  expect(
    parseMcpToolError(await harness.client.callTool(next)).error.code,
  ).toBe("resource_constraint");

  const chunks: string[] = [];
  let offset: number | null = 0;
  do {
    const response = await harness.client.callTool({
      ...fallback,
      arguments: {
        ...fallback.arguments,
        view: { ...fallback.arguments.view, offset },
      },
    });
    expect(response.isError).not.toBe(true);
    const page = analysisViewResultSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    if (page.kind !== "evidence-json") throw new Error("Expected a JSON page");
    expect(page.coverage.next_offset ?? Infinity).toBeGreaterThan(offset);
    chunks.push(page.text);
    offset = page.coverage.next_offset;
  } while (offset !== null);
  expect(chunks.join("")).toBe(JSON.stringify(parent));
  expect(records.statistics()).toEqual(before);
});

it("keeps exact JSON paging when the trace query itself would overflow a summary", async () => {
  const query = "x".repeat(ANALYSIS_VIEW_PAGE_BYTES);
  expect(await recoverTrace(query, [], query)).toMatchObject({
    kind: "evidence-json",
    coverage: { exhausted: false },
  });
});

it("delivers complete oversized native trace rows and follows the retained offsets", async () => {
  const large = `oversized retained unknown: ${"x".repeat(ANALYSIS_VIEW_PAGE_BYTES)}`;
  const unknowns = [
    large,
    ...Array.from(
      { length: 40 },
      (_, index) => `location ${index}: ${"x".repeat(31_000)}`,
    ),
  ];
  const parent = createEvidence(
    unknownTarget("not-observed"),
    { id: "rea-workflow", name: "REA workflow", version: "1" },
    {
      operation: "trace_feature",
      parameters: { query: "goal", case_sensitive: false },
      result: { ...traceFixture(), residual_unknowns: unknowns },
      confidence: "derived",
    },
  );
  const { client, session } = await connectRetainedFacts();
  expect(session.recordEvidence(parent).ok).toBe(true);
  const read = async (offset: number) => {
    const response = parseEvidence(
      await callStructured(client, "inspect_analysis_view", {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: {
          kind: "native-feature-trace",
          collection: "unknowns",
          offset,
          limit: unknowns.length,
        },
      }),
    );
    const page = analysisViewResultSchema.parse(response.normalized_result);
    if (
      page.kind !== "native-feature-trace" ||
      page.items.collection !== "unknowns"
    )
      throw new Error("Expected retained trace unknowns page");
    expect(page.parent_evidence_id).toBe(parent.evidence_id);
    expect(page.coverage.total).toBe(unknowns.length);
    return { ...page, items: page.items };
  };
  const first = await read(0);
  expect(first.items.rows).toEqual([{ source_index: 0, value: large }]);
  expect(first.coverage.next_offset).toBe(1);

  const middle = await read(first.coverage.next_offset!);
  const next = middle.coverage.next_offset;
  if (next === null) throw new Error("Expected another byte-limited page");
  expect(next).toBe(1 + middle.items.rows.length);
  const last = await read(next);
  expect(last.coverage).toMatchObject({ next_offset: null, exhausted: true });
  for (const page of [middle, last])
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
  expect([
    ...first.items.rows,
    ...middle.items.rows,
    ...last.items.rows,
  ]).toEqual(unknowns.map((value, source_index) => ({ value, source_index })));
});

it.each(["compact"] as const)(
  "pages retained native trace rows and preserves source coverage across %s offline handoff",
  async (profile) => {
    const result = traceFixture();
    const parent = createEvidence(
      unknownTarget("not-observed"),
      { id: "rea-workflow", name: "REA workflow", version: "1" },
      {
        operation: "trace_feature",
        parameters: { query: "goal", case_sensitive: false },
        result,
        confidence: "derived",
        limitations: ["fixture provider coverage"],
      },
    );
    const setup = async () => {
      const session = createTestBinarySession(() => {
        throw new Error("View must not open a provider");
      });
      const harness = await createApplicationMcpHarness({
        session,
        clientIdentity: { name: "native-feature-view", version: "1" },
        serverOptions: {
          environment: {
            ...process.env,
            REA_MCP_INPUT_SCHEMA_PROFILE: profile,
            REA_MCP_OUTPUT_SCHEMA_PROFILE: profile,
          },
        },
      });
      return { ...harness, session };
    };
    const first = await setup();
    const source = {
      kind: "retained-evidence",
      evidence_id: parent.evidence_id,
    };
    const view = async (
      client: typeof first.client,
      collection: "matches" | "references" | "unknowns",
      offset: number,
      limit: number,
    ) => {
      const response = parseEvidence(
        await callStructured(client, "inspect_analysis_view", {
          source,
          view: { kind: "native-feature-trace", collection, offset, limit },
        }),
      );
      return analysisViewResultSchema.parse(response.normalized_result);
    };
    const root = await createTestTempDirectory(
      "rea-native-feature-trace-view-",
    );
    const path = join(root, "evidence.json");
    try {
      expect(first.session.recordEvidence(parent).ok).toBe(true);
      const summary = analysisViewResultSchema.parse(
        parseEvidence(
          await callStructured(first.client, "inspect_analysis_view", {
            source,
            view: { kind: "summary" },
          }),
        ).normalized_result,
      );
      expect(summary).toMatchObject({
        parent_evidence_id: parent.evidence_id,
        summary: { matches: 1, references: 3, unknowns: 2, truncated: true },
      });
      const firstPage = await view(first.client, "references", 0, 2);
      const lastPage = await view(first.client, "references", 2, 2);
      expect(
        analysisViewResultSchema.safeParse({
          ...firstPage,
          items: { collection: "unknowns", rows: [] },
        }).success,
      ).toBe(false);
      expect(firstPage).toMatchObject({
        coverage: { total: 3, next_offset: 2, exhausted: false },
        items: {
          rows: [
            { source_index: 0, value: result.references[0] },
            { source_index: 1, value: result.references[1] },
          ],
        },
      });
      expect(lastPage).toMatchObject({
        coverage: { total: 3, next_offset: null, exhausted: true },
        items: { rows: [{ source_index: 2, value: result.references[2] }] },
      });
      const filtered = analysisViewResultSchema.parse(
        parseEvidence(
          await callStructured(first.client, "inspect_analysis_view", {
            source,
            view: {
              kind: "native-feature-trace",
              collection: "references",
              source_address: "0x1010",
              offset: 1,
              limit: 1,
            },
          }),
        ).normalized_result,
      );
      expect(filtered).toMatchObject({
        coverage: { total: 2, next_offset: null, exhausted: true },
        items: { rows: [{ source_index: 2, value: result.references[2] }] },
      });
      expect(await view(first.client, "unknowns", 1, 5)).toMatchObject({
        items: {
          rows: [{ source_index: 1, value: result.residual_unknowns[1] }],
        },
      });
      expect(await view(first.client, "matches", 9, 1)).toMatchObject({
        coverage: { status: "empty", total: 1, next_offset: null },
      });
      await callStructured(first.client, "export_evidence_bundle", { path });
    } finally {
      await first.close();
    }
    const second = closedAfterTest(await setup());
    await callStructured(second.client, "import_evidence_bundle", { path });
    expect(await view(second.client, "references", 2, 1)).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      items: { rows: [{ source_index: 2, value: result.references[2] }] },
    });
  },
);
