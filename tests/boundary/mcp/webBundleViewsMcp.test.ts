import { browserUrlTargetIdentity } from "../../../src/domain/browserObservation.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import * as byteBoundedRows from "../../../src/domain/analysisView/byteBoundedViewRows.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import {
  webBundlePageViewResultSchema,
  webBundleSummaryViewResultSchema,
} from "../../../src/domain/analysisView/summarySchemas/webBundleSummarySchemas.js";
import { sampleWebBundleAnalysis } from "../../fixtures/webBundleAnalysis.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

const makeParent = (result = sampleWebBundleAnalysis()) =>
  createEvidence(
    browserUrlTargetIdentity("https://example.test/app"),
    { id: "rea-browser", name: "REA Browser", version: "6.8.0" },
    {
      operation: "analyze_web_bundle",
      parameters: { target_url: "https://example.test/app" },
      result,
    },
  );

const connect = async () => {
  const session = createTestBinarySession(() => {
    throw new Error("selected views must not start a deep provider");
  });
  const { client } = await createApplicationMcpHarness({
    session,
    serverOptions: {
      environment: { ...process.env },
    },
    clientIdentity: { name: "web-bundle-view-mcp", version: "1" },
    schemaValidator: schemaValidation,
  });
  const { toolDefinition } = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
    schemaValidation.assertions,
  );
  const callView = (input: Record<string, unknown>) =>
    client.callTool(
      { name: toolDefinition.name, arguments: input },
      { toolDefinition },
    );
  return { session, callView };
};

it.each(["endpoints", "inferences"] as const)(
  "delivers the complete oversized %s row and its continuation over MCP",
  async (collection) => {
    const original = sampleWebBundleAnalysis();
    const values = [
      "/oversized/" + "x".repeat(ANALYSIS_VIEW_PAGE_BYTES),
      "/next",
    ];
    const result =
      collection === "endpoints"
        ? {
            ...original,
            observations: {
              ...original.observations,
              endpoints: values.map((value) => ({
                ...original.observations.endpoints[0]!,
                value,
              })),
            },
          }
        : {
            ...original,
            inferences: values.map((value) => ({
              ...original.inferences[0]!,
              value,
            })),
          };
    const parent = makeParent(result);
    const { session, callView } = await connect();
    expect(session.recordEvidence(parent).ok).toBe(true);
    const read = async (offset: number) => {
      const reply = await callView({
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: {
          kind: "web-bundle",
          collection,
          fields: ["value"],
          offset,
          limit: 2,
        },
      });
      expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
      return webBundlePageViewResultSchema.parse(
        parseEvidence(reply.structuredContent).normalized_result,
      );
    };
    const first = await read(0);
    expect(first.items).toEqual([{ source_index: 0, value: values[0] }]);
    expect(first.byte_limited).toBe(true);
    expect(first.coverage).toMatchObject({ total: 2, next_offset: 1 });
    const second = await read(first.coverage.next_offset!);
    expect(second.items).toEqual([{ source_index: 1, value: values[1] }]);
    expect(second.byte_limited).toBe(false);
    expect(second.coverage).toMatchObject({ total: 2, next_offset: null });
  },
);

it("projects web bundle summary views over MCP using retained and inline sources", async () => {
  const { session, callView } = await connect();
  const parent = makeParent();
  expect(session.recordEvidence(parent).ok).toBe(true);

  const summaryCall = await callView({
    source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
    view: { kind: "summary" },
  });
  expect(summaryCall.isError, JSON.stringify(summaryCall)).not.toBe(true);
  // A view names the page its parent observed.
  expect(parseEvidence(summaryCall.structuredContent).subject).toEqual(
    parent.subject,
  );

  const summaryResult = webBundleSummaryViewResultSchema.parse(
    parseEvidence(summaryCall.structuredContent).normalized_result,
  );
  expect(summaryResult.kind).toBe("summary");
  expect(summaryResult.parent_operation).toBe("analyze_web_bundle");
  expect(summaryResult.summary).toMatchObject({
    target_url: "https://example.test/app",
    counts: { endpoints: 3, inferences: 2, endpoint_candidates: 1 },
    completeness: { status: "partial" },
  });

  const collectionSummaryCall = await callView({
    source: { kind: "inline", evidence: parent },
    view: { kind: "web-bundle", collection: "summary" },
  });
  expect(collectionSummaryCall.isError).not.toBe(true);

  const collectionSummaryResult = webBundlePageViewResultSchema.parse(
    parseEvidence(collectionSummaryCall.structuredContent).normalized_result,
  );
  expect(collectionSummaryResult.kind).toBe("web-bundle");
  expect(collectionSummaryResult.summary).toMatchObject({
    target_url: "https://example.test/app",
    counts: { endpoints: 3, inferences: 2, endpoint_candidates: 1 },
  });
});

it("pages web bundle endpoints and inferences over MCP using evidence-file source", async () => {
  const { callView } = await connect();
  const parent = makeParent();
  const tempDir = await createTestTempDirectory("rea-webbundle-mcp-");
  const evidenceFile = join(tempDir, "webbundle-evidence.json");
  await writeFile(evidenceFile, JSON.stringify(parent));

  const page1Call = await callView({
    source: { kind: "evidence-file", path: evidenceFile },
    view: {
      kind: "web-bundle",
      collection: "endpoints",
      offset: 0,
      limit: 2,
    },
  });
  expect(page1Call.isError).not.toBe(true);

  const page1 = webBundlePageViewResultSchema.parse(
    parseEvidence(page1Call.structuredContent).normalized_result,
  );
  expect(page1.items).toHaveLength(2);
  expect(page1.items[0]).toMatchObject({
    source_index: 0,
    value: "/api/users",
  });
  expect(page1.items[1]).toMatchObject({
    source_index: 1,
    value: "/api/users",
  });
  expect(page1.coverage).toMatchObject({
    status: "page",
    examined: 2,
    total: 3,
    next_offset: 2,
    exhausted: false,
  });
  expect(page1.completeness.status).toBe("partial");

  const page2Call = await callView({
    source: { kind: "evidence-file", path: evidenceFile },
    view: {
      kind: "web-bundle",
      collection: "endpoints",
      offset: 2,
      limit: 2,
    },
  });
  expect(page2Call.isError).not.toBe(true);

  const page2 = webBundlePageViewResultSchema.parse(
    parseEvidence(page2Call.structuredContent).normalized_result,
  );
  expect(page2.items).toHaveLength(1);
  expect(page2.items[0]).toMatchObject({
    source_index: 2,
    value: "/api/orders",
  });
  expect(page2.coverage).toMatchObject({
    status: "page",
    examined: 1,
    total: 3,
    next_offset: null,
    exhausted: true,
  });

  const candidatesCall = await callView({
    source: { kind: "evidence-file", path: evidenceFile },
    view: {
      kind: "web-bundle",
      collection: "inferences",
      kinds: ["endpoint_candidate"],
    },
  });
  expect(candidatesCall.isError).not.toBe(true);

  const candidatesPage = webBundlePageViewResultSchema.parse(
    parseEvidence(candidatesCall.structuredContent).normalized_result,
  );
  expect(candidatesPage.items).toEqual([
    expect.objectContaining({
      source_index: 0,
      kind: "endpoint_candidate",
      value: "/api/dynamic-user",
      confidence: "low",
    }),
  ]);

  const emptyCall = await callView({
    source: { kind: "evidence-file", path: evidenceFile },
    view: {
      kind: "web-bundle",
      collection: "endpoints",
      offset: 100,
      limit: 10,
    },
  });
  expect(emptyCall.isError).not.toBe(true);

  const emptyPage = webBundlePageViewResultSchema.parse(
    parseEvidence(emptyCall.structuredContent).normalized_result,
  );
  expect(emptyPage.items).toEqual([]);
  expect(emptyPage.coverage).toMatchObject({
    status: "empty",
    examined: 0,
    total: 3,
    next_offset: null,
    exhausted: true,
  });
});

it.each(["endpoints", "inferences"] as const)(
  "visits only selected indices while continuing %s pages",
  async (collection) => {
    const reads: number[][] = [];
    const select =
      byteBoundedRows.selectByteBoundedViewRowsWithSingleRowFallback;
    const observeSelection: typeof select = (rows, view, selection, owner) => {
      const visited: number[] = [];
      reads.push(visited);
      const observed = new Proxy(rows, {
        get(target, property, receiver) {
          if (
            typeof property === "string" &&
            /^(?:0|[1-9]\d*)$/u.test(property)
          )
            visited.push(Number(property));
          return Reflect.get(target, property, receiver);
        },
      });
      return select(observed, view, selection, owner);
    };
    const spy = vi
      .spyOn(byteBoundedRows, "selectByteBoundedViewRowsWithSingleRowFallback")
      .mockImplementation(observeSelection);
    onTestFinished(() => spy.mockRestore());
    const values = Array.from({ length: 100 }, (_, index) =>
      index === 0 || index === 99
        ? `/api/${index}/${"x".repeat(700_000)}`
        : `/api/${index}`,
    );
    // An unselected row also matches the combined filter below.
    values[2] = values[1]!;
    const original = sampleWebBundleAnalysis();
    const result =
      collection === "endpoints"
        ? {
            ...original,
            observations: {
              ...original.observations,
              endpoints: values.map((value) => ({
                ...original.observations.endpoints[0]!,
                value,
              })),
            },
          }
        : {
            ...original,
            inferences: values.map((value) => ({
              ...original.inferences[0]!,
              value,
            })),
          };
    const parent = makeParent(result);
    const { session, callView } = await connect();
    expect(session.recordEvidence(parent).ok).toBe(true);
    for (const [offset, index] of [0, 99].entries()) {
      const reply = await callView({
        source: {
          kind: "retained-evidence",
          evidence_id: parent.evidence_id,
        },
        view: {
          kind: "web-bundle",
          collection,
          indices: [99, 0, 99],
          fields: ["value"],
          offset,
          limit: 2,
        },
      });
      expect(reply.isError).not.toBe(true);
      const page = webBundlePageViewResultSchema.parse(
        parseEvidence(reply.structuredContent).normalized_result,
      );
      expect(page.items).toEqual([
        { source_index: index, value: values[index] },
      ]);
      expect(page.coverage).toMatchObject({
        total: 2,
        next_offset: offset === 0 ? 1 : null,
      });
      expect(page.byte_limited).toBe(offset === 0);
    }
    expect(reads).toEqual([[0, 99], [99]]);
    for (const emptySelection of [
      { indices: [] },
      { indices: [0, 99], values: [] },
    ]) {
      const reply = await callView({
        source: {
          kind: "retained-evidence",
          evidence_id: parent.evidence_id,
        },
        view: {
          kind: "web-bundle",
          collection,
          fields: ["value"],
          ...emptySelection,
        },
      });
      expect(reply.isError).not.toBe(true);
      const page = webBundlePageViewResultSchema.parse(
        parseEvidence(reply.structuredContent).normalized_result,
      );
      expect(page.items).toEqual([]);
      expect(page.coverage).toMatchObject({ total: 0, next_offset: null });
    }
    expect(reads.slice(2)).toEqual([[], []]);
    const filteredReply = await callView({
      source: {
        kind: "retained-evidence",
        evidence_id: parent.evidence_id,
      },
      view: {
        kind: "web-bundle",
        collection,
        indices: [99, 1, 0],
        values: ["/api/1"],
        fields: ["value"],
      },
    });
    expect(filteredReply.isError).not.toBe(true);
    const filteredPage = webBundlePageViewResultSchema.parse(
      parseEvidence(filteredReply.structuredContent).normalized_result,
    );
    expect(filteredPage.items).toEqual([{ source_index: 1, value: "/api/1" }]);
    expect(filteredPage.coverage).toMatchObject({
      total: 1,
      next_offset: null,
    });
    expect(reads.at(-1)).toEqual([0, 1, 99]);
  },
);
