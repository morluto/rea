import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { evtxArchiveSchema } from "../../../src/domain/evtxArchive/evtxArchive.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { connectRetainedFacts } from "../../fixtures/applicationMcpHarness.js";
import { evtxLog } from "../../fixtures/evtxLog.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import {
  cancelledViewScan,
  watchOwnKeys,
  watchRows,
} from "../../support/mcp/cancelledViewScan.js";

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
  const { client, session } = await connectRetainedFacts();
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
  const ordinalOf = (value: unknown) =>
    isRecord(value) &&
    typeof value.ordinal === "number" &&
    value.ordinal >= offset &&
    value.ordinal < offset + limit &&
    value.event_record_id === String(value.ordinal + 1) &&
    value.record_bytes === 28
      ? value.ordinal
      : undefined;
  const retry = await cancelledViewScan({
    client,
    session,
    parent,
    total: limit,
    watch: (visit) => [
      watchOwnKeys(ordinalOf, visit),
      watchRows(events, "iterator", ordinalOf, visit),
    ],
  });
  expect(retry.normalized_result).toMatchObject({
    kind: "summary",
    parent_evidence_id: parent.evidence_id,
    summary: {
      page: { total: 550, offset, returned: limit, next_offset: 461 },
      source_coverage: { event_xml: "partial" },
    },
  });
});
