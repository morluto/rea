import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { closeVerifierResources } from "../../../scripts/lib/verifier-cleanup.mjs";
import * as netTraceService from "../../../src/application/netTrace/NetTraceService.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { netTraceSchema } from "../../../src/domain/netTrace/netTrace.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { createServer } from "../../../src/server/createServer.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { connectRetainedFacts } from "../../fixtures/applicationMcpHarness.js";
import {
  eventBlock,
  exceptionThrownPayload,
  exceptionThrownType,
  metadataBlock,
  netTrace,
  traceStream,
} from "../../fixtures/netTrace.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";
import {
  callStructured,
  linkFixtureClient,
} from "../../support/mcp/mcpFixture.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

fileInspectionTest(
  "pages a saved .NET trace and summarizes it over MCP",
  async ({ client }) => {
    const path = join(
      await createTestTempDirectory("rea-nettrace-mcp-"),
      "app.nettrace",
    );
    await writeFile(path, netTrace(5));
    const paged = await client.callTool({
      name: "inspect_nettrace",
      arguments: { path, offset: 3, max_events: 1 },
    });
    expect(paged.isError, JSON.stringify(paged.content)).not.toBe(true);
    const evidence = parseEvidence(paged.structuredContent);
    const trace = netTraceSchema.parse(evidence.normalized_result);
    expect(trace.events.map(({ ordinal }) => ordinal)).toEqual([3]);
    expect(trace.page).toMatchObject({ total: 5, next_offset: 4 });
    expect(evidence.parameters).toEqual({ path, offset: 3, max_events: 1 });

    const summarized = await client.callTool({
      name: "inspect_nettrace",
      arguments: { path, detail: "summary" },
    });
    expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
      true,
    );
    const view = analysisViewResultSchema.parse(
      parseEvidence(summarized.structuredContent).normalized_result,
    );
    expect(view).toMatchObject({
      kind: "summary",
      parent_operation: "inspect_nettrace",
      summary: {
        page: { total: 5 },
        providers: [{ events: 5 }],
        loss: { lost_events: 0 },
      },
    });
  },
);

it("keeps a completed .NET trace without building its cancelled summary", async () => {
  const path = join(
    await createTestTempDirectory("rea-nettrace-summary-cancellation-"),
    "app.nettrace",
  );
  await writeFile(path, netTrace(5));
  const session = createTestBinarySession(() => {
    throw new Error("Trace inspection must not start a provider");
  });
  const server = createServer({ kind: "session", session });
  server.enableRequestTracking();
  const client = await linkFixtureClient(server, {
    name: "nettrace-summary-cancellation",
    version: "1",
  });
  const controller = new AbortController();
  onTestFinished(async () => {
    controller.abort();
    vi.restoreAllMocks();
    await closeVerifierResources([
      () => client.close(),
      () => server.close(),
      async () => {
        const closed = await session.close();
        if (!closed.ok) throw closed.error;
      },
    ]);
  });
  const inspect = netTraceService.inspectNetTraceEvidence;
  vi.spyOn(netTraceService, "inspectNetTraceEvidence").mockImplementationOnce(
    async (input, resources, options) => {
      const result = await inspect(input, resources, options);
      if (result.ok)
        setImmediate(() =>
          controller.abort(new Error("cancelled after .NET trace inspection")),
        );
      return result;
    },
  );
  const success = vi.spyOn(
    ToolResultDelivery.prototype,
    "toSummarizableEvidenceToolResult",
  );
  const partial = vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  );

  const request = {
    name: "inspect_nettrace",
    arguments: { path, detail: "summary" },
  };
  const outcome = await client
    .callTool(request, { signal: controller.signal })
    .then(
      () => "fulfilled",
      (error: unknown) => error,
    );
  expect(await server.drainRequests(5_000)).toBe(true);
  expect(success).not.toHaveBeenCalled();
  expect(outcome).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining("cancelled after .NET trace inspection"),
  });
  const failure = partial.mock.calls[0]?.[0];
  expect(failure).toMatchObject({
    _tag: "AnalysisCancelledError",
    operation: "inspect_nettrace",
  });
  const parent = parseEvidence(failure?.partialObservation);
  expect(netTraceSchema.parse(parent.normalized_result).page.total).toBe(5);
  expect(session.immutableEvidenceBundle().records).toEqual([parent]);

  await client.ping();
  const retry = await client.callTool(request);
  expect(retry.isError).not.toBe(true);
  expect(
    parseEvidence(retry.structuredContent).normalized_result,
  ).toMatchObject({
    kind: "summary",
    parent_operation: "inspect_nettrace",
    summary: { page: { total: 5 } },
  });
});

it.each([
  {
    label: "a large event page",
    total: 550,
    offset: 101,
    limit: 360,
    providerCount: 1,
    nextOffset: 461,
  },
  {
    label: "several short collections",
    total: 63,
    offset: 0,
    limit: 63,
    providerCount: 63,
    nextOffset: null,
  },
])(
  "stops validating retained .NET trace $label on MCP cancellation",
  async ({ total, offset, limit, providerCount, nextOffset }) => {
    const path = join(
      await createTestTempDirectory("rea-nettrace-retained-cancellation-"),
      "app.nettrace",
    );
    const bytes =
      providerCount === 1
        ? netTrace(total)
        : traceStream([
            metadataBlock(
              Array.from({ length: providerCount }, (_, index) => ({
                id: index + 1,
                provider: `FixtureProvider${index}`,
                eventId: 1,
              })),
            ),
            eventBlock(
              Array.from({ length: total }, (_, index) => ({
                metadataId: index + 1,
                sequence: index + 1,
                payload: Buffer.of(0),
              })),
            ),
          ]);
    await writeFile(path, bytes);
    const { client, session } = await connectRetainedFacts();
    const parent = parseEvidence(
      await callStructured(client, "inspect_nettrace", {
        path,
        offset,
        max_events: limit,
        detail: "complete",
      }),
    );
    const { events, event_types, providers } = netTraceSchema.parse(
      parent.normalized_result,
    );
    expect(events).toHaveLength(limit);
    expect(events[0]?.ordinal).toBe(offset);
    expect(providers).toHaveLength(providerCount);
    expect(event_types).toHaveLength(providerCount);
    const request = {
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: { kind: "summary" },
      },
    };
    const controller = new AbortController();
    const reason = new Error("cancel retained .NET trace event validation");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    const visited = new Set<number>();
    const providerNames = new Set(providers.map(({ name }) => name));
    let cancellationQueued = false;
    const queueCancellation = () => {
      if (cancellationQueued) return;
      cancellationQueued = true;
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    };
    const visit = (value: unknown) => {
      if (!isRecord(value)) return;
      if (
        providerCount > 1 &&
        typeof value.name === "string" &&
        typeof value.sampled === "boolean" &&
        providerNames.has(value.name)
      )
        queueCancellation();
      if (
        value.payload_bytes !== 1 ||
        typeof value.ordinal !== "number" ||
        value.ordinal < offset ||
        value.ordinal >= offset + limit
      )
        return;
      if (providerCount === 1) queueCancellation();
      visited.add(value.ordinal);
    };
    const ownKeys = Reflect.ownKeys;
    const compare = vi.spyOn(Reflect, "ownKeys").mockImplementation((value) => {
      visit(value);
      return ownKeys(value);
    });
    const event = netTraceSchema.shape.events.element;
    const parseEvent = event.safeParse;
    const scan = vi
      .spyOn(event, "safeParse")
      .mockImplementation((value, config) => {
        visit(value);
        return parseEvent(value, config);
      });
    const provider = netTraceSchema.shape.providers.element;
    const parseProvider = provider.safeParse;
    const scanProviders = vi
      .spyOn(provider, "safeParse")
      .mockImplementation((value, config) => {
        visit(value);
        return parseProvider(value, config);
      });
    const restore = () => {
      compare.mockRestore();
      scan.mockRestore();
      scanProviders.mockRestore();
      observed.restore();
    };
    onTestFinished(() => {
      controller.abort();
      restore();
    });
    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(pending, ".NET trace event validation");
    expect(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(
      new Promise<never>(() => undefined),
      ".NET trace summary cancellation",
    );
    restore();
    expect.soft(visited.size).toBeLessThan(limit);
    expect.soft(observed.replies).toEqual([]);
    expect(session.immutableEvidenceBundle().records).toEqual([parent]);
    await expect(client.ping()).resolves.toEqual({});

    const retry = parseEvidence(
      await callStructured(client, request.name, request.arguments),
    );
    expect(
      analysisViewResultSchema.parse(retry.normalized_result),
    ).toMatchObject({
      kind: "summary",
      parent_evidence_id: parent.evidence_id,
      summary: {
        page: {
          total,
          offset,
          returned: limit,
          next_offset: nextOffset,
        },
        providers: Array.from({ length: Math.min(providerCount, 20) }, () => ({
          events: total / providerCount,
        })),
      },
    });
  },
);

fileInspectionTest(
  "decodes an opted-in runtime exception over MCP",
  async ({ client }) => {
    const path = join(
      await createTestTempDirectory("rea-nettrace-mcp-exception-"),
      "app.nettrace",
    );
    const payload = exceptionThrownPayload();
    await writeFile(
      path,
      traceStream([
        metadataBlock([exceptionThrownType]),
        eventBlock([{ sequence: 1, payload }]),
      ]),
    );
    const options = { path, max_exception_payload_bytes: payload.length };
    const result = await client.callTool({
      name: "inspect_nettrace",
      arguments: { ...options, detail: "complete" },
    });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const evidence = parseEvidence(result.structuredContent);
    expect(evidence.parameters).toEqual(options);
    const trace = netTraceSchema.parse(evidence.normalized_result);
    expect(trace.events[0]?.exception_payload).toMatchObject({
      status: "decoded",
      exception_type: "System.InvalidOperationException",
      exception_message: "fixture café 🚦",
    });
    const summarized = await client.callTool({
      name: "inspect_nettrace",
      arguments: { ...options, detail: "summary" },
    });
    expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
      true,
    );
    const view = analysisViewResultSchema.parse(
      parseEvidence(summarized.structuredContent).normalized_result,
    );
    expect(view).toMatchObject({
      kind: "summary",
      summary: {
        source_coverage: { payloads: { decoded: 1, unavailable: 0 } },
      },
    });
  },
);
