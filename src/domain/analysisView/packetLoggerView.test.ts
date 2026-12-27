import { expect, it } from "vitest";
import { bleWearablePacketLoggerFixture } from "../../../tests/fixtures/packetLogger.js";
import { parsePacketLoggerSteps } from "../packetLogger/packetLoggerParser.js";
import { projectAnalysisView } from "./analysisView.js";

it("projects a bounded PacketLogger summary view and rejects unsupported or malformed rows", () => {
  const bytes = bleWearablePacketLoggerFixture("big-endian");
  const steps = parsePacketLoggerSteps(bytes, {
    path: "/fixtures/ble.pklg",
    sha256: "b".repeat(64),
    bytes: bytes.length,
  });
  let step = steps.next();
  while (!step.done) step = steps.next();
  const parsed = step.value;
  const parent = {
    predicateType: "rea.packetlogger-inventory",
    evidenceId: `ev_${"b".repeat(64)}`,
    operation: "inspect_packetlogger",
    normalizedResult: parsed,
    limitations: parsed.limitations,
  };
  const summary = projectAnalysisView(parent, { kind: "summary" });
  expect(summary.ok).toBe(true);
  if (!summary.ok) return;
  expect(summary.value).toMatchObject({
    kind: "summary",
    parent_operation: "inspect_packetlogger",
    parent_evidence_id: parent.evidenceId,
    summary: {
      byte_order: "big-endian",
      connections: [
        expect.objectContaining({
          connection_handle: 0x0040,
          device_name: "Wearable Band",
        }),
      ],
      att_handle_activity: [
        expect.objectContaining({ attribute_handle: 0x0042 }),
        expect.objectContaining({ attribute_handle: 0x0044 }),
      ],
      page: { total: 12, returned: 12, next_offset: null },
      source_coverage: { status: "complete-within-scope" },
    },
  });

  const malformed = projectAnalysisView(
    {
      ...parent,
      normalizedResult: {
        ...parsed,
        records: parsed.records.map((record, index) =>
          index === 0 ? { ...record, payload_bytes: -1 } : record,
        ),
      },
    },
    { kind: "summary" },
  );
  expect(malformed).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: ["source", "normalized_result", "records", 0, "payload_bytes"],
        }),
      ]),
    },
  });

  const unsupported = projectAnalysisView(parent, {
    kind: "page",
    collection: "modules",
    offset: 0,
    limit: 10,
  });
  expect(unsupported.ok).toBe(false);
});
