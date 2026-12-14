import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { ZipReader } from "@zip.js/zip.js";
import { expect, it, vi } from "vitest";

import { fixtureArtifact } from "../../tests/fixtures/artifactEvidence.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { expectZipEnumerationEntryLimit } from "../../tests/support/expectZipEnumerationEntryLimit.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  androidBugreportSchema,
  inspectAndroidBugreportInputSchema,
  type InspectAndroidBugreportInput,
} from "../domain/android/bugreport.js";
import { bufferByteSource } from "../domain/byteSource.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { ArtifactReaderFailure } from "../resources/index.js";
import {
  ANDROID_BUGREPORT_FIXTURE_REPORT as REPORT,
  ANDROID_BUGREPORT_FIXTURE_TEXT as TEXT,
  androidBugreportFixture,
} from "./AndroidBugreport.fixture.js";
import {
  BUGREPORT_LIMITATIONS,
  parseAndroidBugreport,
} from "./AndroidBugreportParser.js";
import { AndroidBugreportProvider } from "./AndroidBugreportProvider.js";

const defaults = inspectAndroidBugreportInputSchema.parse({
  path: "/artifacts/bugreport-fixture.zip",
});

const parse = async (
  bytes: Uint8Array,
  input: Partial<InspectAndroidBugreportInput> = {},
  signal?: AbortSignal,
) => {
  const selected = { ...defaults, ...input };
  return androidBugreportSchema.parse(
    await parseAndroidBugreport(
      bufferByteSource(bytes),
      fixtureArtifact(selected.path, bytes),
      selected,
      signal,
    ),
  );
};

const lineOf = (text: string): number =>
  TEXT.split("\n").findIndex((line) => line.startsWith(text)) + 1;
const offsetOf = (text: string): number =>
  Buffer.byteLength(TEXT.slice(0, TEXT.indexOf(text)));

it("reads the version, header, section index, service dumps and member roles", async () => {
  const report = await parse(await androidBugreportFixture());
  expect(report.format_version).toBe("2.0");
  expect(report.main_report).toEqual({
    name: REPORT,
    path: REPORT,
    bytes: Buffer.byteLength(TEXT),
    lines: TEXT.split("\n").length - 1,
    selected_by: "main-entry",
  });
  expect(report.header).toMatchObject({
    dumpstate_time: "2026-01-02 03:04:05",
    build: "BUILD.1",
    build_fingerprint:
      "'brand/product/fixture_device:16/BUILD.1/1:user/release-keys'",
    bootloader: "unknown",
    sdk_version: "36",
    kernel: "Linux version 6.6.0-fixture",
    format_version: "2.0",
  });
  expect(
    report.sections.map(({ title, command, line, duration_seconds }) => ({
      title,
      command,
      line,
      duration_seconds,
    })),
  ).toEqual([
    {
      title: "DUMPSYS CRITICAL",
      command: "/system/bin/dumpsys",
      line: lineOf("------ DUMPSYS CRITICAL ("),
      duration_seconds: 2.434,
    },
    {
      title: "SYSTEM LOG",
      command: "logcat -v threadtime -v printable -v uid -d *:v",
      line: lineOf("------ SYSTEM LOG"),
      duration_seconds: 0.326,
    },
    {
      title: "BLOCKED PROCESS WAIT-CHANNELS",
      command: null,
      line: lineOf("------ BLOCKED PROCESS"),
      duration_seconds: 0.004,
    },
    {
      title: "DUMPSYS",
      command: "/system/bin/dumpsys",
      line: lineOf("------ DUMPSYS ("),
      duration_seconds: 1.5,
    },
  ]);
  const log = report.sections[1]!;
  // A section's range addresses its text in the expanded report.
  expect(
    Buffer.from(TEXT)
      .subarray(log.byte_offset, log.byte_offset + log.byte_length)
      .toString(),
  ).toBe(
    TEXT.slice(
      TEXT.indexOf("------ SYSTEM LOG"),
      TEXT.indexOf("------ BLOCKED PROCESS"),
    ),
  );
  expect(log.byte_offset).toBe(offsetOf("------ SYSTEM LOG"));
  expect(
    report.services.map(({ name, priority, section, duration_seconds }) => ({
      name,
      priority,
      section,
      duration_seconds,
    })),
  ).toEqual([
    {
      name: "SurfaceFlinger",
      priority: "CRITICAL",
      section: 0,
      duration_seconds: 0.007,
    },
    {
      name: "activity",
      priority: "CRITICAL",
      section: 0,
      duration_seconds: 0.765,
    },
    { name: "activity", priority: null, section: 3, duration_seconds: 1.25 },
  ]);
  expect(report.unmatched_durations).toEqual([
    {
      title: "DUMPSYS CRITICAL PROTO",
      seconds: 0.531,
      line: lineOf("------ 0.531s"),
    },
  ]);
  expect(
    Object.fromEntries(report.contents.map(({ path, role }) => [path, role])),
  ).toEqual({
    "version.txt": "version",
    "proto/activity_CRITICAL.proto": "proto",
    "FS/proc/meminfo": "filesystem-copy",
    "FS/data/tombstones/tombstone_00": "tombstone",
    "FS/data/tombstones/tombstone_00.pb": "tombstone",
    "FS/data/anr/anr_2026-01-01-00-00-00-000": "anr-trace",
    [REPORT]: "main-report",
    "main_entry.txt": "main-entry",
    "dumpstate_log.txt": "dumpstate-log",
  });
  expect(report.coverage).toEqual({
    status: "complete",
    entries: 9,
    examined_report_bytes: Buffer.byteLength(TEXT),
  });
});

it("gives the same index for a deflated report", async () => {
  const stored = await parse(await androidBugreportFixture());
  const deflated = await parse(
    await androidBugreportFixture({ deflate: true }),
  );
  expect(deflated.sections).toEqual(stored.sections);
  expect(deflated.services).toEqual(stored.services);
});

it("scans the only root report when main_entry.txt is absent, and says so", async () => {
  const report = await parse(
    await androidBugreportFixture({ members: { "main_entry.txt": null } }),
  );
  expect(report.main_report).toMatchObject({
    path: REPORT,
    selected_by: "single-candidate",
  });
  expect(report.sections).toHaveLength(4);
  expect(report.limitations).toContain(
    BUGREPORT_LIMITATIONS.singleCandidate(REPORT),
  );
});

it("scans nothing when main_entry.txt names a missing member and two candidates remain", async () => {
  const report = await parse(
    await androidBugreportFixture({
      members: {
        "main_entry.txt": "bugreport-gone.txt\n",
        "bugreport-second.txt": TEXT,
      },
    }),
  );
  expect(report).toMatchObject({
    main_report: null,
    header: null,
    sections: [],
    services: [],
    coverage: { status: "partial", entries: 10, examined_report_bytes: 0 },
  });
  expect(report.contents.map(({ role }) => role)).not.toContain("main-report");
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      BUGREPORT_LIMITATIONS.mainEntryMissing("bugreport-gone.txt"),
      BUGREPORT_LIMITATIONS.noMainReport,
    ]),
  );
});

it("inventories an archive with no report at all", async () => {
  const report = await parse(
    await androidBugreportFixture({
      members: { "main_entry.txt": null, [REPORT]: null, "version.txt": null },
    }),
  );
  expect(report).toMatchObject({
    format_version: null,
    main_report: null,
    coverage: { status: "partial", entries: 6 },
  });
  expect(report.limitations).toContain(BUGREPORT_LIMITATIONS.noMainReport);
});

it("reports a report that is not dumpstate output without inventing an index", async () => {
  const report = await parse(
    await androidBugreportFixture({ report: "plain text\nwithout markers\n" }),
  );
  expect(report).toMatchObject({
    main_report: { lines: 2 },
    header: null,
    sections: [],
    coverage: { status: "complete" },
  });
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      BUGREPORT_LIMITATIONS.noHeader,
      BUGREPORT_LIMITATIONS.noSections,
    ]),
  );
});

it("reports a version.txt that differs from the printed format version, or cannot be decoded", async () => {
  const differs = await parse(
    await androidBugreportFixture({ members: { "version.txt": "1.0\n" } }),
  );
  expect(differs.format_version).toBe("1.0");
  expect(differs.limitations).toContain(
    BUGREPORT_LIMITATIONS.versionMismatch("1.0", "2.0"),
  );
  const undecodable = await parse(
    await androidBugreportFixture({
      members: { "version.txt": Uint8Array.from([0xff, 0xfe]) },
    }),
  );
  expect(undecodable.format_version).toBeNull();
  expect(undecodable.limitations).toContain(
    BUGREPORT_LIMITATIONS.notUtf8("version.txt"),
  );
  const oversized = await parse(
    await androidBugreportFixture({
      members: { "version.txt": "2".repeat(300) },
    }),
    { max_line_bytes: 256 },
  );
  expect(oversized.format_version).toBeNull();
  expect(oversized.limitations).toContain(
    BUGREPORT_LIMITATIONS.oversizedTextMember("version.txt", 256),
  );
});

it("marks coverage partial when a marker line is cut at max_line_bytes", async () => {
  const report = await parse(
    await androidBugreportFixture({
      report: `${TEXT}------ ${"LONG TITLE ".repeat(40)}(x) ------\n`,
    }),
    { max_line_bytes: 256 },
  );
  expect(report.sections).toHaveLength(4);
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(
    BUGREPORT_LIMITATIONS.truncatedMarkers(1, 256),
  );
});

it("marks coverage partial and names a header field cut at max_line_bytes", async () => {
  const kernel = `Kernel: Linux version ${"6".repeat(400)}`;
  const report = await parse(
    await androidBugreportFixture({
      report: TEXT.replace("Kernel: Linux version 6.6.0-fixture", kernel),
    }),
    { max_line_bytes: 256 },
  );
  expect(report.header).toMatchObject({ build: "BUILD.1", kernel: null });
  expect(report.sections).toHaveLength(4);
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(
    BUGREPORT_LIMITATIONS.truncatedHeaderFields(["kernel"], 256),
  );
  const raised = await parse(
    await androidBugreportFixture({
      report: TEXT.replace("Kernel: Linux version 6.6.0-fixture", kernel),
    }),
    { max_line_bytes: 1024 },
  );
  expect(raised.header?.kernel).toBe(kernel.slice("Kernel: ".length));
  expect(raised.coverage.status).toBe("complete");
});

it("names a header field printed with undecodable bytes and marks coverage partial", async () => {
  const text = Buffer.from(TEXT);
  const at =
    text.indexOf(Buffer.from("Build: BUILD.1")) + "Build: BUILD".length;
  // Replace the "." of BUILD.1 with a byte that is not valid UTF-8.
  text[at] = 0xff;
  const report = await parse(await androidBugreportFixture({ report: text }));
  expect(report.header).toMatchObject({ build: null, sdk_version: "36" });
  expect(report.sections).toHaveLength(4);
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(
    BUGREPORT_LIMITATIONS.undecodableHeaderFields(["build"]),
  );
});

it("reports the main report under the inventory's path rules and keeps its stored name", async () => {
  // Decomposed e-acute, a literal backslash and a leading ./ in the stored name.
  const stored = "./bugreport-cafe\u0301\\x.txt";
  const report = await parse(
    await androidBugreportFixture({
      members: {
        [REPORT]: null,
        [stored]: TEXT,
        "main_entry.txt": "bugreport-cafe\u0301\\x.txt\n",
      },
    }),
  );
  expect(report.main_report).toMatchObject({
    name: stored,
    // NFC, ./ removed, backslash literal: inspect_artifact's logical_path.
    path: "bugreport-caf\u00e9\\x.txt",
    selected_by: "main-entry",
  });
  expect(
    report.contents.find(({ role }) => role === "main-report"),
  ).toMatchObject({ name: stored, path: "bugreport-caf\u00e9\\x.txt" });
  expect(report.sections).toHaveLength(4);
});

it("refuses a report above max_report_bytes with its declared size", async () => {
  const failure: unknown = await parse(await androidBugreportFixture(), {
    max_report_bytes: 64,
  }).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ParseFailureError);
  expect(failure).toMatchObject({
    failure: {
      kind: "limit",
      limit: {
        name: "max_report_bytes",
        maximum: 64,
        required: Buffer.byteLength(TEXT),
      },
    },
  });
});

it("refuses more sections and service dumps than max_records", async () => {
  const failure: unknown = await parse(await androidBugreportFixture(), {
    max_records: 3,
  }).catch((cause: unknown) => cause);
  expect(failure).toMatchObject({
    constructor: ParseFailureError,
    failure: { kind: "limit", limit: { name: "max_records", maximum: 3 } },
  });
});

it("stops ZIP enumeration at the entry budget and reports the declared total", async () => {
  const bytes = await androidBugreportFixture({
    members: Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [
        `FS/proc/${String(index)}/mountinfo`,
        "x",
      ]),
    ),
  });
  await expectZipEnumerationEntryLimit(bytes, (maximum) =>
    parse(bytes, { max_entries: maximum }),
  );
});

it("fails without partial success when the report's data does not match its checksum", async () => {
  const bytes = Buffer.from(await androidBugreportFixture());
  // Flip stored report bytes; the directory still describes the original.
  bytes.write("XXXXXXXX", bytes.indexOf(Buffer.from("ACTIVITY MANAGER")));
  const failure: unknown = await parse(bytes).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ParseFailureError);
  expect(failure).toMatchObject({ failure: { kind: "malformed" } });
});

it("refuses bytes that are not a ZIP as another format", async () => {
  const failure: unknown = await parse(Buffer.from(TEXT)).catch(
    (cause: unknown) => cause,
  );
  expect(failure).toMatchObject({
    constructor: ParseFailureError,
    failure: { kind: "unrecognized" },
  });
});

it("reports unknown coverage when the central directory leaves bytes unaccounted", async () => {
  const packed = Buffer.from(await androidBugreportFixture());
  // Splice opaque bytes in front of the central directory and move the
  // end-of-central-directory offset past them, as an omitted local entry would.
  const eocd = packed.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const directory = packed.readUInt32LE(eocd + 16);
  const hidden = Buffer.alloc(64, 0x41);
  const bytes = Buffer.concat([
    packed.subarray(0, directory),
    hidden,
    packed.subarray(directory),
  ]);
  bytes.writeUInt32LE(directory + hidden.length, eocd + hidden.length + 16);
  const report = await parse(bytes);
  expect(report.coverage.status).toBe("unknown");
  expect(report.sections).toHaveLength(4);
});

it("reports cancellation during the report scan with the caller's reason", async () => {
  const bytes = await androidBugreportFixture();
  const controller = new AbortController();
  const reason = { source: "caller-request", operation: "cancel" };
  const original = ZipReader.prototype.getEntriesGenerator;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        if (!entry.directory && entry.filename === REPORT) {
          const getData = entry.getData.bind(entry);
          entry.getData = (writer, options) => {
            controller.abort(reason);
            return getData(writer, options);
          };
        }
        yield entry;
      }
      return true;
    });
  try {
    const failure: unknown = await parse(bytes, {}, controller.signal).catch(
      (cause: unknown) => cause,
    );
    expect(failure).toBeInstanceOf(ArtifactReaderFailure);
    expect(failure).toMatchObject({ reason: "cancelled" });
    expect((failure as ArtifactReaderFailure).cancellation?.reason).toBe(
      reason,
    );
  } finally {
    enumeration.mockRestore();
  }
});

it("reads a bugreport file through the provider and names the budget that stopped it", async () => {
  const root = await createTestTempDirectory("rea-bugreport-provider-");
  const path = join(root, "bugreport.zip");
  const bytes = await androidBugreportFixture();
  await writeFile(path, bytes);
  const provider = new AndroidBugreportProvider();
  try {
    const read = await provider.inspect(
      inspectAndroidBugreportInputSchema.parse({ path }),
    );
    if (!read.ok) throw read.error;
    expect(read.value).toMatchObject({
      artifact: { path, bytes: bytes.length },
      main_report: { path: REPORT },
    });
    const refused = await provider.inspect(
      inspectAndroidBugreportInputSchema.parse({ path, max_records: 2 }),
    );
    if (refused.ok) throw new Error("expected the record budget refusal");
    expect(projectAnalysisError(refused.error)).toMatchObject({
      code: "resource_constraint",
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_records",
          effective_value: 2,
          minimum: 1,
          maximum: 262_144,
        },
      },
    });
  } finally {
    await provider.close();
  }
});
