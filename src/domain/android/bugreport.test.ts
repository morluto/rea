import { expect, it } from "vitest";

import {
  androidBugreportEntryRole,
  androidBugreportMarker,
  isAndroidBugreportReportName,
} from "./bugreport.js";

it.each([
  [
    "------ SYSTEM LOG (logcat -v threadtime -d *:v) ------",
    {
      kind: "section",
      title: "SYSTEM LOG",
      command: "logcat -v threadtime -d *:v",
    },
  ],
  [
    "------ BLOCKED PROCESS WAIT-CHANNELS ------",
    { kind: "section", title: "BLOCKED PROCESS WAIT-CHANNELS", command: null },
  ],
  // The command keeps its own parentheses and colons.
  [
    "------ SERIALIZE PERFETTO TRACE (/data/tmp_trace: 2026-12-14 13:17:04) ------",
    {
      kind: "section",
      title: "SERIALIZE PERFETTO TRACE",
      command: "/data/tmp_trace: 2026-12-14 13:17:04",
    },
  ],
  [
    "------ VM TRACES (cat a (b) c) ------",
    { kind: "section", title: "VM TRACES", command: "cat a (b) c" },
  ],
  [
    "------ 2.434s was the duration of 'DUMPSYS CRITICAL' ------",
    { kind: "section-duration", title: "DUMPSYS CRITICAL", seconds: 2.434 },
  ],
  [
    "------ 0s was the duration of 'it's quoted' ------",
    { kind: "section-duration", title: "it's quoted", seconds: 0 },
  ],
  [
    "DUMP OF SERVICE CRITICAL SurfaceFlinger:",
    { kind: "service", name: "SurfaceFlinger", priority: "CRITICAL" },
  ],
  [
    "DUMP OF SERVICE activity:",
    { kind: "service", name: "activity", priority: null },
  ],
  [
    "DUMP OF SERVICE android.hardware.light.ILights/default:",
    {
      kind: "service",
      name: "android.hardware.light.ILights/default",
      priority: null,
    },
  ],
  [
    "--------- 0.765s was the duration of dumpsys activity, ending at: 2026-12-14 13:17:05",
    { kind: "service-duration", name: "activity", seconds: 0.765 },
  ],
] as const)("recognizes %s", (line, marker) => {
  expect(androidBugreportMarker(line)).toEqual(marker);
});

it.each([
  "",
  "ordinary body text",
  "--------- beginning of main",
  "------ unterminated heading",
  "------  ------",
  "DUMP OF SERVICE without a trailing colon",
  " ------ INDENTED (x) ------",
  "-------------------------------------------------------------------------------",
])("treats %j as body text", (line) => {
  expect(androidBugreportMarker(line)).toBeUndefined();
});

it.each([
  ["a heading of repeated ` (`", `------ ${" (".repeat(500_000)}`],
  [
    "a closed heading of repeated ` (`",
    `------ ${" (".repeat(500_000)}) ------`,
  ],
  [
    "a duration of repeated quotes",
    `------ 1s was the duration of ${"'".repeat(1_000_000)} ------`,
  ],
  [
    "a service heading of repeated spaces",
    `DUMP OF SERVICE ${"A ".repeat(500_000)}:`,
  ],
  [
    "a service duration of repeated endings",
    `--------- 1s was the duration of dumpsys ${", ending at: ".repeat(80_000)}`,
  ],
])("reads %s in time that grows with its length", (_label, line) => {
  const started = performance.now();
  androidBugreportMarker(line);
  // The overlapping patterns this replaced took minutes at one megabyte.
  expect(performance.now() - started).toBeLessThan(1000);
});

it("keeps the first ` (` as the start of the command and refuses empty titles", () => {
  expect(androidBugreportMarker("------  (a) (b) ------")).toEqual({
    kind: "section",
    title: " (a)",
    command: "b",
  });
  expect(
    androidBugreportMarker("------ 1s was the duration of '' ------"),
  ).toEqual({
    kind: "section",
    title: "1s was the duration of ''",
    command: null,
  });
  expect(
    androidBugreportMarker("------ fasts was the duration of 'T' ------"),
  ).toEqual({
    kind: "section",
    title: "fasts was the duration of 'T'",
    command: null,
  });
  expect(androidBugreportMarker("DUMP OF SERVICE CRITICAL:")).toEqual({
    kind: "service",
    name: "CRITICAL",
    priority: null,
  });
  expect(
    androidBugreportMarker(
      "--------- 2s was the duration of dumpsys a, ending at: b, ending at: now",
    ),
  ).toEqual({ kind: "service-duration", name: "a, ending at: b", seconds: 2 });
});

it.each([
  ["bugreport-x-1.txt", "main-report"],
  ["main_entry.txt", "main-entry"],
  ["version.txt", "version"],
  ["dumpstate_log.txt", "dumpstate-log"],
  ["FS/data/tombstones/tombstone_00", "tombstone"],
  ["FS/data/tombstones/tombstone_00.pb", "tombstone"],
  ["FS/data/anr/anr_2026-05-21-14-14-39-072", "anr-trace"],
  ["FS/proc/1/mountinfo", "filesystem-copy"],
  ["proto/activity.proto", "proto"],
  ["visible_windows.zip", "other"],
  // A second report-shaped member is not the selected report.
  ["bugreport-other.txt", "other"],
  ["nested/version.txt", "other"],
] as const)("assigns %s the %s role", (path, role) => {
  expect(androidBugreportEntryRole(path, "bugreport-x-1.txt")).toBe(role);
});

it("names only root bugreport-*.txt members as report candidates", () => {
  expect(isAndroidBugreportReportName("bugreport-a-b-2026.txt")).toBe(true);
  expect(isAndroidBugreportReportName("FS/bugreport-a.txt")).toBe(false);
  expect(isAndroidBugreportReportName("bugreport-a.zip")).toBe(false);
  expect(isAndroidBugreportReportName("dumpstate_log.txt")).toBe(false);
});
