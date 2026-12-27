import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { evtxArchiveSchema } from "../../../src/domain/evtxArchive/evtxArchive.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { connectRetainedFacts } from "../../fixtures/applicationMcpHarness.js";
import { evtxLog } from "../../fixtures/evtxLog.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import { observeTrackedToolCall } from "../../support/mcpToolCallObserver.js";

fileInspectionTest(
  "advertises inspect_evtx_archive offset and pages records over MCP",
  async ({ client }) => {
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === "inspect_evtx_archive",
    );
    expect(advertised?.inputSchema.properties).toHaveProperty("offset");
    const root = await createTestTempDirectory("rea-evtx-mcp-");
    const path = join(root, "exported.evtx");
    await writeFile(path, evtxLog(5));
    const response = await client.callTool({
      name: "inspect_evtx_archive",
      arguments: { path, offset: 3, max_records: 1 },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    const archive = evtxArchiveSchema.parse(evidence.normalized_result);
    expect(
      archive.events.map((event) => [event.ordinal, event.event_record_id]),
    ).toEqual([[3, "4"]]);
    expect(archive.page).toEqual({
      offset: 3,
      limit: 1,
      returned: 1,
      total: 5,
      next_offset: 4,
    });
    expect(
      archive.diagnostics.map(({ code, message }) => [code, message]),
    ).toEqual([
      [
        "record-limit-reached",
        "Listed 1 of 5 records at max_records=1; repeat with offset=4 for the next records.",
      ],
    ]);
    expect(archive.source_coverage.status).toBe("complete-within-scope");
    expect(evidence.parameters).toEqual({ path, offset: 3, max_records: 1 });
  },
);

it("stops validating retained EVTX records when MCP cancels a summary", async () => {
  const path = join(
    await createTestTempDirectory("rea-evtx-summary-cancellation-"),
    "exported.evtx",
  );
  await writeFile(path, evtxLog(550));
  const { client, server, session } = await connectRetainedFacts();
  const offset = 101;
  const limit = 360;
  const parent = parseEvidence(
    await callStructured(client, "inspect_evtx_archive", {
      path,
      offset,
      max_records: limit,
      detail: "complete",
    }),
  );
  const { events } = evtxArchiveSchema.parse(parent.normalized_result);
  expect(events).toHaveLength(limit);
  expect(events[0]).toMatchObject({ ordinal: offset, event_record_id: "102" });
  const request = {
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "summary" },
    },
  };
  const controller = new AbortController();
  const reason = new Error("cancel retained EVTX record validation");
  const queued = phaseArrival();
  const observed = observeTrackedToolCall(server, request.name);
  const visited = new Set<number>();
  const ordinalOf = (value: unknown) =>
    isRecord(value) &&
    typeof value.ordinal === "number" &&
    value.ordinal >= offset &&
    value.ordinal < offset + limit &&
    value.event_record_id === String(value.ordinal + 1) &&
    value.record_bytes === 28
      ? value.ordinal
      : undefined;
  const visit = (value: unknown) => {
    const ordinal = ordinalOf(value);
    if (ordinal === undefined) return;
    if (visited.size === 0) {
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    }
    visited.add(ordinal);
  };
  const ownKeys = Reflect.ownKeys;
  const compare = vi.spyOn(Reflect, "ownKeys").mockImplementation((value) => {
    visit(value);
    return ownKeys(value);
  });
  const iterator = Array.prototype[Symbol.iterator];
  Array.prototype[Symbol.iterator] = function (this: unknown[]) {
    const rows = iterator.call(this);
    if (this.length !== limit || ordinalOf(this[0]) !== offset) return rows;
    const next = rows.next.bind(rows);
    rows.next = () => {
      const step = next();
      if (!step.done) visit(step.value);
      return step;
    };
    return rows;
  };
  const restore = async () => {
    Array.prototype[Symbol.iterator] = iterator;
    compare.mockRestore();
    await observed.restore();
  };
  onTestFinished(async () => {
    controller.abort();
    await restore();
  });
  const pending = settledCause(
    client.callTool(request, { signal: controller.signal }),
  );
  await queued.reached(pending, "EVTX record validation");
  expect(await pending).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason.message),
  });
  await observed.settled("EVTX summary cancellation");
  await restore();
  expect.soft(visited.size).toBeLessThan(limit);
  expect.soft(observed.replies).toEqual([]);
  expect(session.immutableEvidenceBundle().records).toEqual([parent]);
  await expect(client.ping()).resolves.toEqual({});

  const retry = parseEvidence(
    await callStructured(client, request.name, request.arguments),
  );
  expect(retry.normalized_result).toMatchObject({
    kind: "summary",
    parent_evidence_id: parent.evidence_id,
    summary: {
      page: { total: 550, offset, returned: limit, next_offset: 461 },
      source_coverage: { event_xml: "partial" },
    },
  });
});
