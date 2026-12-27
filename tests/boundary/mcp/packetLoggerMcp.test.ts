import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { packetLoggerSchema } from "../../../src/domain/packetLogger/packetLogger.js";
import { bleWearablePacketLoggerFixture } from "../../fixtures/packetLogger.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";

fileInspectionTest(
  "pages, filters, extracts ATT hex, and summarizes a PacketLogger capture over MCP",
  async ({ client }) => {
    const path = join(
      await createTestTempDirectory("rea-pklg-mcp-"),
      "bluetoothd-hci-latest.pklg",
    );
    await writeFile(path, bleWearablePacketLoggerFixture("big-endian"));

    const filtered = await client.callTool({
      name: "inspect_packetlogger",
      arguments: {
        path,
        att_only: true,
        attribute_handle: 0x0044,
        max_att_payload_bytes: 32,
        detail: "complete",
      },
    });
    expect(filtered.isError, JSON.stringify(filtered.content)).not.toBe(true);
    const evidence = parseEvidence(filtered.structuredContent);
    const capture = packetLoggerSchema.parse(evidence.normalized_result);
    expect(capture.records).toHaveLength(1);
    expect(capture.records[0]?.att_value_hex).toBe("8100002020");
    expect(evidence.parameters).toEqual({
      path,
      att_only: true,
      attribute_handle: 0x0044,
      max_att_payload_bytes: 32,
    });

    const summarized = await client.callTool({
      name: "inspect_packetlogger",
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
      parent_operation: "inspect_packetlogger",
      summary: {
        byte_order: "big-endian",
        connections: [
          expect.objectContaining({
            connection_handle: 0x0040,
            device_name: "Wearable Band",
          }),
        ],
        page: { total: 12 },
      },
    });

    const retained = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: evidence.evidence_id,
        },
        view: { kind: "summary" },
      },
    });
    expect(retained.isError, JSON.stringify(retained.content)).not.toBe(true);
    expect(
      analysisViewResultSchema.parse(
        parseEvidence(retained.structuredContent).normalized_result,
      ),
    ).toMatchObject({
      kind: "summary",
      parent_evidence_id: evidence.evidence_id,
      parent_operation: "inspect_packetlogger",
    });
  },
);
