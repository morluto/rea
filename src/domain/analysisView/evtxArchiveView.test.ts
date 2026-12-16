import { describe, expect, it } from "vitest";
import { projectEvtxArchiveView } from "./evtxArchiveView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

const SHA = "a".repeat(64);
const EVIDENCE_ID = `ev_${"b".repeat(64)}`;

/** A report saved before the reader decoded XML: header-only records, not-decoded coverage. */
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
