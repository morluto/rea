import { expectInvalidInspectionInputs } from "../../../tests/support/expectInvalidInspectionInputs.js";
import { lateCancellationEvidence } from "../../../tests/support/lateCancellationEvidence.js";
import { expect, it } from "vitest";
import { ok } from "../../domain/result.js";
import { AndroidBugreportService } from "./AndroidBugreportService.js";
import type { AndroidBugreport } from "../../domain/android/bugreport.js";

const identity = {
  id: "fixture-android-bugreport",
  name: "Source-owned bugreport reader seam",
  version: "1",
};
const extent = { line: 2, byte_offset: 8, line_count: 3, byte_length: 40 };
const report: AndroidBugreport = {
  artifact: {
    path: "/artifacts/bugreport.zip",
    sha256: "a".repeat(64),
    bytes: 64,
  },
  format_version: "2.0",
  main_report: {
    name: "bugreport-device.txt",
    path: "bugreport-device.txt",
    bytes: 48,
    lines: 4,
    selected_by: "main-entry",
  },
  header: null,
  sections: [
    { title: "DUMPSYS", command: "dumpsys", ...extent, duration_seconds: 1 },
  ],
  services: [
    {
      name: "activity",
      priority: null,
      section: 0,
      ...extent,
      line: 3,
      duration_seconds: null,
    },
  ],
  unmatched_durations: [],
  contents: [
    {
      name: "bugreport-device.txt",
      path: "bugreport-device.txt",
      uncompressed_size: 48,
      compressed_size: 48,
      role: "main-report",
      encrypted: false,
    },
  ],
  coverage: { status: "complete", entries: 1, examined_report_bytes: 48 },
  limitations: [
    "This workflow reads an acquired bugreport ZIP without a device, ADB, shell or network; it reports what the device wrote, not the device's current or complete state.",
  ],
};

const serviceOver = (
  inspect: ConstructorParameters<typeof AndroidBugreportService>[0]["inspect"],
) => new AndroidBugreportService({ close: async () => {}, identity, inspect });

it("rejects relative paths, extra arguments, and NUL paths before reading", async () => {
  await expectInvalidInspectionInputs(
    report,
    "bugreport.zip",
    serviceOver,
    "/artifacts/bugreport\0.zip",
  );
});

it("retains completed Evidence and caller selections on late cancellation", async () => {
  const evidence = await lateCancellationEvidence(
    report,
    { source: "caller-request", operation: "cancel" },
    serviceOver,
  );
  expect(evidence).toMatchObject({
    operation: "inspect_android_bugreport",
    parameters: { path: report.artifact.path },
    normalized_result: report,
  });
});

it.each([
  ["scanned more than max_report_bytes", {}, { max_report_bytes: 47 }],
  ["indexed more records than max_records", {}, { max_records: 1 }],
  [
    "places a service dump in a section that does not exist",
    { services: [{ ...report.services[0]!, section: 1 }] },
    {},
  ],
  [
    "carries an index without a scanned report",
    {
      main_report: null,
      coverage: { ...report.coverage, examined_report_bytes: 0 },
    },
    {},
  ],
  [
    "examined a different byte count than the report it names",
    { coverage: { ...report.coverage, examined_report_bytes: 40 } },
    {},
  ],
] satisfies readonly (readonly [
  string,
  Partial<AndroidBugreport>,
  Record<string, number>,
])[])(
  "refuses a provider report that %s",
  async (_label, change, selection) => {
    const changed: AndroidBugreport = { ...report, ...change };
    const result = await serviceOver(async () => ok(changed)).inspect({
      path: report.artifact.path,
      ...selection,
    });
    expect(result.ok).toBe(false);
  },
);
