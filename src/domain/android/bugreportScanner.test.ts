import { expect, it } from "vitest";

import { ParseFailureError } from "../parseFailure.js";
import { AndroidBugreportScanner } from "./bugreportScanner.js";

const REPORT = [
  "========================================================",
  "== dumpstate: 2026-01-02 03:04:05",
  "========================================================",
  "",
  "Build: BUILD.1",
  "Build fingerprint: 'brand/product/device:16/BUILD.1/1:user/release-keys'",
  "Bootloader: unknown",
  "Android SDK version: 36",
  "Kernel: Linux version 6.6",
  "Command line: a=b",
  "Uptime: up 0 weeks",
  "Bugreport format version: 2.0",
  "Build: a later line is not the header's",
  "",
  "------ DUMPSYS CRITICAL (/system/bin/dumpsys) ------",
  "DUMP OF SERVICE CRITICAL SurfaceFlinger:",
  "Build: body text, not a header field",
  "--------- 0.007s was the duration of dumpsys SurfaceFlinger, ending at: 2026-01-02 03:04:06",
  "DUMP OF SERVICE CRITICAL activity:",
  "state",
  "------ 2.5s was the duration of 'DUMPSYS CRITICAL' ------",
  "------ 0.5s was the duration of 'DUMPSYS CRITICAL PROTO' ------",
  "------ BLOCK STAT (/sys/block/a/stat) ------",
  "1 2 3",
  "------ 0.001s was the duration of 'BLOCK STAT' ------",
  "------ BLOCK STAT (/sys/block/b/stat) ------",
  "------ 0.002s was the duration of 'BLOCK STAT' ------",
  "------ NO DURATION ------",
  "tail",
];
const TEXT = `${REPORT.join("\n")}\n`;
const offsetOf = (line: number): number =>
  Buffer.byteLength(REPORT.slice(0, line - 1).join("\n")) + (line > 1 ? 1 : 0);

const scan = (
  text: string | Uint8Array,
  options: { chunk?: number; maxLineBytes?: number; maxRecords?: number } = {},
) => {
  const bytes = typeof text === "string" ? Buffer.from(text) : text;
  const scanner = new AndroidBugreportScanner({
    maxLineBytes: options.maxLineBytes ?? 4096,
    maxRecords: options.maxRecords ?? 1024,
  });
  const chunk = options.chunk ?? bytes.length;
  for (let at = 0; at < bytes.length; at += chunk)
    scanner.push(bytes.subarray(at, at + chunk));
  return scanner.finish();
};

it("indexes header fields, sections, service dumps and durations with exact extents", () => {
  const result = scan(TEXT);
  expect(result.header).toEqual({
    dumpstate_time: "2026-01-02 03:04:05",
    build: "BUILD.1",
    build_fingerprint: "'brand/product/device:16/BUILD.1/1:user/release-keys'",
    bootloader: "unknown",
    radio: null,
    network: null,
    sdk_version: "36",
    kernel: "Linux version 6.6",
    uptime: "up 0 weeks",
    format_version: "2.0",
    dumpstate_info: null,
  });
  expect(result).toMatchObject({
    lines: REPORT.length,
    bytes: Buffer.byteLength(TEXT),
    truncatedMarkerLines: 0,
    truncatedHeaderFields: [],
    undecodableHeaderFields: [],
    undecodableMarkerLines: 0,
    unmatchedServiceDurations: 0,
  });
  expect(result.sections).toEqual([
    {
      title: "DUMPSYS CRITICAL",
      command: "/system/bin/dumpsys",
      line: 15,
      byte_offset: offsetOf(15),
      line_count: 8,
      byte_length: offsetOf(23) - offsetOf(15),
      duration_seconds: 2.5,
    },
    {
      title: "BLOCK STAT",
      command: "/sys/block/a/stat",
      line: 23,
      byte_offset: offsetOf(23),
      line_count: 3,
      byte_length: offsetOf(26) - offsetOf(23),
      duration_seconds: 0.001,
    },
    {
      title: "BLOCK STAT",
      command: "/sys/block/b/stat",
      line: 26,
      byte_offset: offsetOf(26),
      line_count: 2,
      byte_length: offsetOf(28) - offsetOf(26),
      duration_seconds: 0.002,
    },
    {
      title: "NO DURATION",
      command: null,
      line: 28,
      byte_offset: offsetOf(28),
      line_count: 2,
      byte_length: Buffer.byteLength(TEXT) - offsetOf(28),
      duration_seconds: null,
    },
  ]);
  expect(result.services).toEqual([
    {
      name: "SurfaceFlinger",
      priority: "CRITICAL",
      section: 0,
      line: 16,
      byte_offset: offsetOf(16),
      line_count: 3,
      byte_length: offsetOf(19) - offsetOf(16),
      duration_seconds: 0.007,
    },
    {
      name: "activity",
      priority: "CRITICAL",
      section: 0,
      line: 19,
      byte_offset: offsetOf(19),
      // A service dump ends at the next section heading.
      line_count: 4,
      byte_length: offsetOf(23) - offsetOf(19),
      duration_seconds: null,
    },
  ]);
  expect(result.unmatchedDurations).toEqual([
    { title: "DUMPSYS CRITICAL PROTO", seconds: 0.5, line: 22 },
  ]);
});

it.each([1, 2, 7, 64, 1000])(
  "gives the same index when the bytes arrive in %i-byte chunks",
  (chunk) => {
    expect(scan(TEXT, { chunk })).toEqual(scan(TEXT));
  },
);

it("handles CRLF line ends and a last line without a terminator", () => {
  const result = scan("------ A (x) ------\r\nbody\r\n------ B ------");
  expect(result.lines).toBe(3);
  expect(result.sections).toMatchObject([
    { title: "A", command: "x", line: 1, line_count: 2, byte_length: 27 },
    { title: "B", command: null, line: 3, line_count: 1, byte_length: 15 },
  ]);
  expect(result.bytes).toBe(42);
});

it("scans past a long body line and counts a marker cut at the line budget", () => {
  const long = "x".repeat(10_000);
  const cut = `------ ${"T".repeat(400)} ------`;
  const result = scan(`------ A ------\n${long}\n${cut}\n------ B ------\n`, {
    maxLineBytes: 256,
    chunk: 100,
  });
  expect(result.sections.map(({ title }) => title)).toEqual(["A", "B"]);
  expect(result.truncatedMarkerLines).toBe(1);
  expect(result.lines).toBe(4);
  // The long line's bytes still count toward the extent that contains it.
  expect(result.sections[0]?.byte_length).toBe(
    "------ A ------\n".length + long.length + 1 + cut.length + 1,
  );
});

it("names a header field whose line was cut at the line budget instead of leaving it absent", () => {
  const result = scan(
    [
      "== dumpstate: 2026-01-02 03:04:05",
      "Build: BUILD.1",
      `Kernel: ${"k".repeat(400)}`,
      `Unrelated: ${"u".repeat(400)}`,
      "------ A ------",
      `Uptime: ${"body text after the first section".repeat(20)}`,
    ].join("\n"),
    { maxLineBytes: 256 },
  );
  expect(result.header).toMatchObject({ build: "BUILD.1", kernel: null });
  expect(result.truncatedHeaderFields).toEqual(["kernel"]);
  expect(result.truncatedMarkerLines).toBe(0);
  expect(scan("Build: BUILD.1\n").truncatedHeaderFields).toEqual([]);
});

it("reports no header and no sections for text that is not dumpstate output", () => {
  expect(scan("just\nsome\ntext\n")).toMatchObject({
    header: null,
    sections: [],
    services: [],
    lines: 3,
  });
  expect(scan("")).toMatchObject({ header: null, lines: 0, bytes: 0 });
});

it("pairs a duration with the newest heading of that name still waiting", () => {
  const result = scan(
    [
      "------ T (first) ------",
      "------ T (second) ------",
      "------ 2s was the duration of 'T' ------",
      "------ 1s was the duration of 'T' ------",
      "------ 3s was the duration of 'T' ------",
      "--------- 1s was the duration of dumpsys nobody, ending at: now",
    ].join("\n"),
  );
  expect(
    result.sections.map(({ command, duration_seconds }) => [
      command,
      duration_seconds,
    ]),
  ).toEqual([
    ["first", 1],
    ["second", 2],
  ]);
  expect(result.unmatchedDurations).toEqual([
    { title: "T", seconds: 3, line: 5 },
  ]);
  expect(result.unmatchedServiceDurations).toBe(1);
});

it("leaves a header field unread when its value is not valid UTF-8, and names it", () => {
  const result = scan(
    Buffer.concat([
      Buffer.from("== dumpstate: 2026-01-02 03:04:05\nBuild: BUILD"),
      Buffer.from([0xff]),
      Buffer.from("\nKernel: Linux\nBootloader: bad"),
      Buffer.from([0xc3]),
      Buffer.from("\nBootloader: later-valid\n------ A ------\n"),
    ]),
  );
  // The undecodable Build value is not stored with a substituted character.
  expect(result.header).toMatchObject({
    build: null,
    kernel: "Linux",
    // A later valid line for the same field is read.
    bootloader: "later-valid",
  });
  expect(result.undecodableHeaderFields).toEqual(["build"]);
  expect(result.undecodableMarkerLines).toBe(0);
});

it("does not count a heading that contains a literal U+FFFD as undecodable", () => {
  const result = scan("Build: B\uFFFD\n------ A\uFFFD ------\n");
  expect(result.header?.build).toBe("B\uFFFD");
  expect(result.sections).toMatchObject([{ title: "A\uFFFD" }]);
  expect(result.undecodableMarkerLines).toBe(0);
  expect(result.undecodableHeaderFields).toEqual([]);
});

it("counts an indexed marker whose title is not valid UTF-8", () => {
  const result = scan(
    Buffer.concat([
      Buffer.from("------ A"),
      Buffer.from([0xff]),
      Buffer.from(" ------\n"),
    ]),
  );
  expect(result.sections).toMatchObject([{ title: "A�" }]);
  expect(result.undecodableMarkerLines).toBe(1);
});

it("refuses more records than max_records and names the budget", () => {
  const text = Array.from(
    { length: 5 },
    (_, index) => `------ S${String(index)} ------`,
  ).join("\n");
  expect(() => scan(text, { maxRecords: 4 })).toThrowError(ParseFailureError);
  try {
    scan(text, { maxRecords: 4 });
  } catch (cause: unknown) {
    expect(cause).toMatchObject({
      failure: { kind: "limit", limit: { name: "max_records", maximum: 4 } },
    });
  }
  expect(scan(text, { maxRecords: 5 }).sections).toHaveLength(5);
});
