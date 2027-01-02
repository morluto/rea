import { describe, expect, it } from "vitest";
import {
  prepareReportArrayProjector,
  projectAnalysisView,
} from "./analysisView.js";
import { projectEvtxArchiveView } from "./evtxArchiveView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

const SHA = "a".repeat(64);
const EVIDENCE_ID = `ev_${"b".repeat(64)}`;

const savedReport = () => ({
  archive_id: `evtx_archive_${"c".repeat(64)}`,
  format: "evtx" as const,
  artifact: { path: "/artifacts/Security.evtx", sha256: SHA, bytes: 65_664 },
  file_version: {
    major: 3,
    minor: 1,
    header_block_bytes: 128,
    chunk_count: 1,
    physical_chunk_count: 1,
  },
  chunks: [],
  events: [
    {
      event_id: `evtx_event_${"d".repeat(64)}`,
      ordinal: 0,
      chunk_number: 0,
      chunk_offset: 512,
      event_record_id: "1",
      header_timestamp: null,
      header_timestamp_ms: null,
      record_bytes: 60,
    },
  ],
  page: { offset: 0, limit: 1, returned: 1, total: 1, next_offset: null },
  diagnostics: [],
  summary: {
    chunks: 0,
    events: 1,
    diagnostics: 0,
  },
  source_coverage: {
    scope: "record-headers" as const,
    status: "complete-within-scope" as const,
    event_xml: "not-decoded" as const,
    typed_payload_values: "not-decoded" as const,
    templates: "not-resolved" as const,
    record_checksums: "not-verified" as const,
    network: "not-contacted" as const,
  },
  limitations: [],
});

const parent = (normalizedResult: unknown): AnalysisViewParent => ({
  predicateType: "rea.analysis",
  evidenceId: EVIDENCE_ID,
  operation: "inspect_evtx_archive",
  normalizedResult,
  limitations: [],
  artifact: { path: "/artifacts/Security.evtx", sha256: SHA },
});

it("shares the EVTX validation checkpoint across record data arrays", () => {
  const report = savedReport();
  const first = report.events[0]!;
  const data = Array.from({ length: 32 }, () => ({ name: null, value: null }));
  const source = parent({
    ...report,
    events: [
      { ...first, data },
      { ...first, ordinal: 1, event_record_id: "2", data },
    ],
    page: { ...report.page, limit: 2, returned: 2, total: 2 },
    summary: { ...report.summary, events: 2 },
  });
  const view = { kind: "summary" } as const;
  const steps = prepareReportArrayProjector(source, view);
  try {
    expect(steps.next().done).toBe(false);
  } finally {
    steps.return(undefined);
  }
  expect(projectAnalysisView(source, view)).toMatchObject({
    ok: true,
    value: { summary: { page: { returned: 2, total: 2 } } },
  });
});

it.each([
  [null, ["data"]],
  [[{ name: "Fixture", value: 5 }], ["data", 0, "value"]],
] as const)("preserves malformed EVTX data paths", (data, path) => {
  const report = savedReport();
  const result = projectAnalysisView(
    parent({
      ...report,
      events: [{ ...report.events[0], event_record_id: "invalid", data }],
    }),
    { kind: "summary" },
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: ["source", "normalized_result", "events", 0, "event_record_id"],
        }),
        expect.objectContaining({
          path: ["source", "normalized_result", "events", 0, ...path],
        }),
      ]),
    },
  });
});

describe("projectEvtxArchiveView", () => {
  it("summarizes a report saved before the reader decoded XML", () => {
    const result = projectEvtxArchiveView(parent(savedReport()), {
      kind: "summary",
    });
    if (!result.ok) throw result.error;
    expect(result.value).not.toHaveProperty(
      "summary.summary.events_without_xml",
    );
    expect(result.value).not.toHaveProperty(
      "summary.source_coverage.xml_projection_limit",
    );
    expect(result.value).toMatchObject({
      kind: "summary",
      parent_evidence_id: EVIDENCE_ID,
      artifact: { path: "/artifacts/Security.evtx", sha256: SHA },
      summary: {
        page: { offset: 0, limit: 1, returned: 1, total: 1 },
        source_coverage: { event_xml: "not-decoded" },
      },
    });
  });
});
