import { expect, it } from "vitest";
import { createEvidence } from "../evidence.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { ANDROID_BUGREPORT_SUMMARY_SLOWEST_SECTIONS } from "./androidBugreportView.js";
import { androidBugreportSummaryViewResultSchema } from "./summarySchemas/androidBugreportSummarySchema.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";

// Durations 0..13 seconds, with two untimed sections and one tie.
const durations = [3, 9, null, 1, 13, 9, 0, 2, 4, 5, 6, 7, 8, 10, null, 11, 12];
const report = {
  artifact: {
    path: "/artifacts/bugreport.zip",
    sha256: "a".repeat(64),
    bytes: 100,
  },
  format_version: "2.0",
  main_report: {
    name: "bugreport-device.txt",
    path: "bugreport-device.txt",
    bytes: 1700,
    lines: 170,
    selected_by: "main-entry",
  },
  header: {
    dumpstate_time: "2026-01-02 03:04:05",
    build: "BUILD.1",
    build_fingerprint: null,
    bootloader: null,
    radio: null,
    network: null,
    sdk_version: "36",
    kernel: null,
    uptime: null,
    format_version: "2.0",
    dumpstate_info: null,
  },
  sections: durations.map((duration_seconds, index) => ({
    title: `SECTION ${String(index)}`,
    command: null,
    line: index * 10 + 1,
    byte_offset: index * 100,
    line_count: 10,
    byte_length: 100,
    duration_seconds,
  })),
  services: [
    {
      name: "activity",
      priority: null,
      section: 0,
      line: 2,
      byte_offset: 10,
      line_count: 2,
      byte_length: 20,
      duration_seconds: null,
    },
  ],
  unmatched_durations: [{ title: "for_each_pid", seconds: 0.5, line: 5 }],
  contents: (
    [
      ["bugreport-device.txt", "main-report"],
      ["FS/data/tombstones/tombstone_00", "tombstone"],
      ["FS/data/tombstones/tombstone_01", "tombstone"],
      ["FS/data/anr/anr_1", "anr-trace"],
    ] as const
  ).map(([path, role]) => ({
    name: path,
    path,
    uncompressed_size: 12,
    compressed_size: 12,
    role,
    encrypted: false,
  })),
  coverage: { status: "unknown", entries: 4, examined_report_bytes: 1700 },
  limitations: ["Archive condition"],
};

const parent = (): AnalysisViewParent => {
  const evidence = createEvidence(
    {
      path: report.artifact.path,
      sha256: report.artifact.sha256,
      format: "file",
    },
    {
      id: "rea-android-bugreport",
      name: "REA Android bugreport reader",
      version: "1",
    },
    {
      operation: "inspect_android_bugreport",
      parameters: {},
      result: report,
      limitations: ["Parent condition", "Selection condition"],
    },
  );
  return {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    normalizedResult: report,
    subject: evidence.subject,
    limitations: evidence.limitations,
  };
};

it("keeps the header, counts and slowest sections in the retained summary", () => {
  const input = parent();
  const result = projectAnalysisView(
    input,
    analysisViewRequestSchema.parse({ kind: "summary" }),
  );
  if (!result.ok) throw result.error;
  const view = androidBugreportSummaryViewResultSchema.parse(result.value);
  expect(view.summary).toMatchObject({
    format_version: "2.0",
    header: { build: "BUILD.1", sdk_version: "36" },
    section_count: 17,
    service_count: 1,
    unmatched_duration_count: 1,
    tombstone_count: 2,
    anr_trace_count: 1,
    content_count: 4,
    limitation_count: 1,
    coverage: { status: "unknown", entries: 4 },
    // Fifteen sections are timed; the ten slowest are listed.
    timed_sections_omitted: 15 - ANDROID_BUGREPORT_SUMMARY_SLOWEST_SECTIONS,
  });
  expect(
    view.summary.slowest_sections.map(({ title, duration_seconds }) => [
      title,
      duration_seconds,
    ]),
  ).toEqual([
    ["SECTION 4", 13],
    ["SECTION 16", 12],
    ["SECTION 15", 11],
    ["SECTION 13", 10],
    // A tie keeps report order.
    ["SECTION 1", 9],
    ["SECTION 5", 9],
    ["SECTION 12", 8],
    ["SECTION 11", 7],
    ["SECTION 10", 6],
    ["SECTION 9", 5],
  ]);
  // Index rows stay in the complete parent.
  expect(view.summary).not.toHaveProperty("sections");
  expect(view).toMatchObject({
    parent_evidence_id: input.evidenceId,
    coverage: { status: "complete-within-view", examined: 4, total: 4 },
  });
  expect(view.limitations).toEqual([
    "Archive condition",
    "Parent condition",
    "Selection condition",
  ]);
});
