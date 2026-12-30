import { expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { AuditdLogArtifactReader } from "./AuditdLogArtifactReader.js";
import { ARTIFACT_CLASSIFICATION_PREFIX_BYTES } from "./ArtifactClassificationProbe.js";
import {
  AUDITD_RETAINED_EVENT_TYPE_LIMIT,
  AUDITD_RETAINED_OMITTED_TYPE_LIMIT,
  AUDITD_RETAINED_RECORD_LIMIT,
  AUDITD_RETAINED_TYPE_LIMIT,
} from "../domain/linux/auditdLog.js";
import { ArtifactReaderFailure } from "../resources/ArtifactReader.js";
import { collectEntriesWithCoverage } from "../../tests/fixtures/artifactEntries.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { classifyArtifactBytesAtPath } from "../../tests/fixtures/artifactClassification.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";

const record = (
  type: string,
  seconds: number,
  millis: number | string,
  serial: number,
  body: string,
): string =>
  `type=${type} msg=audit(${String(seconds)}.${String(millis)}:${String(serial)}): ${body}`;

const writeLog = (name: string, text: string | Uint8Array): Promise<string> =>
  createTestTempFile("rea-auditd-", name, text);

const metadataOf = async (data: string | Uint8Array) => {
  const reader = closedAfterTest(
    new AuditdLogArtifactReader(await writeLog("audit.log", data)),
  );
  const { entries, coverage } = await collectEntriesWithCoverage(reader);
  expect(entries).toHaveLength(0);
  const limitations = coverage.flatMap((traversal) => traversal.limitations);
  const metadata = reader.formatMetadata();
  if (metadata?.kind !== "auditd-log")
    throw new Error("Expected auditd-log metadata");
  return { ...metadata, limitations };
};

const EXECUTION_EVENT = [
  record(
    "SYSCALL",
    1700000000,
    123,
    1000,
    "arch=c000003e syscall=59 success=yes",
  ),
  record("EXECVE", 1700000000, 123, 1000, "argc=1 a0=whoami"),
  record("PATH", 1700000000, 123, 1000, 'item=0 name="/usr/bin/whoami"'),
  record("CWD", 1700000000, 123, 1000, 'cwd="/root"'),
  record("PROCTITLE", 1700000000, 123, 1000, "7072696D617279"),
].join("\n");

it("joins records sharing an audit event identity into one event", async () => {
  const metadata = await metadataOf(`${EXECUTION_EVENT}\n`);
  expect(metadata.record_count).toBe(5);
  expect(metadata.event_count).toBe(1);
  expect(metadata.events).toHaveLength(1);
  const [event] = metadata.events;
  expect(event?.event_id).toBe("1700000000.123:1000");
  expect(event?.event_seconds).toBe(1700000000);
  expect(event?.event_millis).toBe(123);
  expect(event?.serial).toBe(1000);
  expect(event?.record_count).toBe(5);
  expect(event?.first_line).toBe(1);
  expect(event?.last_line).toBe(5);
  expect(event?.record_types).toEqual([
    { type: "CWD", count: 1 },
    { type: "EXECVE", count: 1 },
    { type: "PATH", count: 1 },
    { type: "PROCTITLE", count: 1 },
    { type: "SYSCALL", count: 1 },
  ]);
  expect(metadata.event_type_counts).toContainEqual({
    type: "SYSCALL",
    count: 1,
  });
});

it("keeps events apart across different serials at the same timestamp", async () => {
  const metadata = await metadataOf(
    [
      record("SYSCALL", 1700000000, 123, 1000, "success=yes"),
      record("SYSCALL", 1700000000, 123, 1001, "success=yes"),
      record("SYSCALL", 1700000000, 124, 1000, "success=yes"),
    ].join("\n"),
  );
  expect(metadata.event_count).toBe(3);
  expect(metadata.events.map((event) => event.event_id)).toEqual([
    "1700000000.123:1000",
    "1700000000.123:1001",
    "1700000000.124:1000",
  ]);
});

it("counts a record type repeated for one event without dropping it", async () => {
  const metadata = await metadataOf(
    [
      record("PATH", 1700000000, 123, 1000, "item=0"),
      record("PATH", 1700000000, 123, 1000, "item=1"),
      record("PATH", 1700000000, 123, 1000, "item=2"),
      record("PATH", 1700000000, 123, 1000, "item=1"),
    ].join("\n"),
  );
  const [event] = metadata.events;
  expect(event?.record_count).toBe(4);
  expect(event?.duplicate_record_count).toBe(1);
  expect(event?.record_types).toEqual([{ type: "PATH", count: 3 }]);
  expect(metadata.duplicate_record_count).toBe(1);
});

it("keeps every path of a multi-path event apart and counted", async () => {
  const metadata = await metadataOf(
    [
      record(
        "SYSCALL",
        1700000000,
        123,
        1000,
        "items=2 syscall=82 success=yes",
      ),
      record("PATH", 1700000000, 123, 1000, 'item=0 name="/tmp/from"'),
      record("PATH", 1700000000, 123, 1000, 'item=1 name="/tmp/to"'),
    ].join("\n"),
  );
  const [event] = metadata.events;
  expect(event?.record_count).toBe(3);
  expect(event?.duplicate_record_count).toBe(0);
  expect(metadata.duplicate_record_count).toBe(0);
  expect(event?.record_types).toEqual([
    { type: "PATH", count: 2 },
    { type: "SYSCALL", count: 1 },
  ]);
});

it.each([
  ["seconds", [999_999_999_999, 999, 9], [1_000_000_000_000, 0, 1]],
  [
    "serial",
    [1700000000, 0, 999_999_999_999],
    [1700000000, 0, 1_000_000_000_000],
  ],
  [
    "milliseconds",
    [1700000000, 7, Number.MAX_SAFE_INTEGER],
    [1700000000, 8, 1],
  ],
] as const)(
  "orders audit records by numeric %s within each node",
  async (_field, earlier, later) => {
    const first = record(
      "SYSCALL",
      earlier[0],
      earlier[1],
      earlier[2],
      "success=yes",
    );
    const second = record(
      "SYSCALL",
      later[0],
      later[1],
      later[2],
      "success=yes",
    );
    const ordered = await metadataOf(
      [first, second, second, "node=other " + first].join("\n"),
    );
    expect(ordered.out_of_order_record_count).toBe(0);
    expect(ordered.event_count).toBe(3);
    const reversed = await metadataOf([second, first, first].join("\n"));
    expect(reversed.out_of_order_record_count).toBe(2);
  },
);

it("reports interleaved and out-of-order records instead of reordering them", async () => {
  const metadata = await metadataOf(
    [
      record("SYSCALL", 1700000000, 200, 4, "success=yes"),
      record("SYSCALL", 1700000000, 100, 3, "success=no"),
      record("EXECVE", 1700000000, 200, 4, "argc=1"),
    ].join("\n"),
  );
  expect(metadata.event_count).toBe(2);
  expect(metadata.events.map((event) => event.event_id)).toEqual([
    "1700000000.200:4",
    "1700000000.100:3",
  ]);
  expect(metadata.events[0]?.interleaved).toBe(true);
  expect(metadata.events[1]?.interleaved).toBe(false);
  expect(metadata.interleaved_event_count).toBe(1);
  expect(metadata.out_of_order_record_count).toBe(1);
});

it("counts an interleaved event whose later record is past the display sample", async () => {
  const lines = Array.from({ length: 32 }, (_, index) =>
    record("SYSCALL", 1700000000, 100, index + 1, "success=yes"),
  );
  lines.push(
    record("SYSCALL", 1700000000, 200, 40, "success=yes"),
    record("SYSCALL", 1700000000, 300, 41, "success=yes"),
    record("EXECVE", 1700000000, 200, 40, "argc=1"),
  );
  const metadata = await metadataOf(lines.join("\n"));
  expect(metadata.event_count).toBe(34);
  expect(metadata.events).toHaveLength(32);
  expect(metadata.omitted_events).toBe(2);
  expect(metadata.events.some((event) => event.interleaved)).toBe(false);
  expect(metadata.interleaved_event_count).toBe(1);
});

it("keeps malformed lines as diagnostics without dropping valid events", async () => {
  const metadata = await metadataOf(
    [
      record("SYSCALL", 1700000000, 123, 1000, "success=yes"),
      "this line is not an auditd record",
      "type=EXECVE msg=audit(broken): argc=1",
    ].join("\n"),
  );
  expect(metadata.record_count).toBe(1);
  expect(metadata.event_count).toBe(1);
  expect(metadata.malformed_line_count).toBe(2);
  expect(metadata.malformed_lines).toHaveLength(2);
  expect(metadata.malformed_lines[0]?.line).toBe(2);
  expect(metadata.malformed_lines[0]?.excerpt).toBe(
    "this line is not an auditd record",
  );
});

it("keeps the same event identity apart across different nodes", async () => {
  const metadata = await metadataOf(
    [
      record("SYSCALL", 1700000000, 123, 1000, "success=yes"),
      `node=host1 ${record("EXECVE", 1700000000, 123, 1000, "argc=1")}`,
      `node=host2 ${record("SYSCALL", 1700000000, 123, 1000, "success=yes")}`,
    ].join("\n"),
  );
  expect(metadata.event_count).toBe(3);
  expect(metadata.events.map((event) => event.node)).toEqual([
    null,
    "host1",
    "host2",
  ]);
  expect(metadata.events.every((event) => event.record_count === 1)).toBe(true);
  expect(metadata.duplicate_record_count).toBe(0);
});

it("pads every event timestamp millis to three digits", async () => {
  const metadata = await metadataOf(
    [
      record("SYSCALL", 1700000000, 7, 1000, "success=yes"),
      record("EXECVE", 1700000000, "050", 1001, "argc=1"),
    ].join("\n"),
  );
  expect(metadata.events.map((event) => event.event_id)).toEqual([
    "1700000000.007:1000",
    "1700000000.050:1001",
  ]);
});

it("treats split EXECVE records as continuations, not duplicates", async () => {
  const metadata = await metadataOf(
    [
      record("SYSCALL", 1700000000, 123, 1000, "items=0 syscall=59"),
      record("EXECVE", 1700000000, 123, 1000, "argc=3 a0=10 a1=20"),
      record("EXECVE", 1700000000, 123, 1000, "a2=30 a3=40"),
      record("EXECVE", 1700000000, 123, 1000, "a4=50"),
    ].join("\n"),
  );
  const [event] = metadata.events;
  expect(event?.duplicate_record_count).toBe(0);
  expect(event?.record_types).toEqual([
    { type: "EXECVE", count: 3 },
    { type: "SYSCALL", count: 1 },
  ]);
});

it("still counts a byte-identical record as a duplicate", async () => {
  const metadata = await metadataOf(
    [
      record("EXECVE", 1700000000, 123, 1000, "argc=1 a0=whoami"),
      record("EXECVE", 1700000000, 123, 1000, "argc=1 a0=whoami"),
    ].join("\n"),
  );
  expect(metadata.duplicate_record_count).toBe(1);
  expect(metadata.events[0]?.record_types).toEqual([
    { type: "EXECVE", count: 1 },
  ]);
});

const NON_UTF8 = Buffer.from([
  ...Buffer.from(record("USER", 1700000000, 123, 1000, "pid=1 msg=")),
  0x80,
  0x0a,
  ...Buffer.from(record("USER", 1700000000, 123, 1000, "pid=1 msg=")),
  0x81,
  0x0a,
]);

it("keeps records with distinct non-UTF-8 bodies apart", async () => {
  const metadata = await metadataOf(NON_UTF8);
  const [event] = metadata.events;
  expect(event?.duplicate_record_count).toBe(0);
  expect(event?.record_types).toEqual([{ type: "USER", count: 2 }]);
});

it("counts a contiguous tail event once past the retained window", async () => {
  const lines = Array.from({ length: 4096 }, (_unused, index) =>
    record("SYSCALL", 1700000000, 100, 1000 + index, "success=yes"),
  );
  lines.push(
    record("SYSCALL", 1700000000, 200, 5000, "success=yes"),
    record("EXECVE", 1700000000, 200, 5000, "argc=1 a0=whoami"),
    record("PATH", 1700000000, 200, 5000, 'item=0 name="/usr/bin/whoami"'),
  );
  const metadata = await metadataOf(`${lines.join("\n")}\n`);
  expect(metadata.event_count).toBe(4097);
  expect(metadata.omitted_events).toBe(4097 - 32);
  expect(metadata.event_count_upper_bound).toBe(false);
});

it("reports the tail event total as an upper bound when a run repeats", async () => {
  const lines = Array.from({ length: 4096 }, (_unused, index) =>
    record("SYSCALL", 1700000000, 100, 1000 + index, "success=yes"),
  );
  lines.push(
    record("SYSCALL", 1700000000, 200, 5000, "success=yes"),
    record("SYSCALL", 1700000000, 300, 6000, "success=yes"),
    record("SYSCALL", 1700000000, 200, 5000, "success=yes"),
  );
  const metadata = await metadataOf(`${lines.join("\n")}\n`);
  expect(metadata.event_count).toBe(4099);
  expect(metadata.event_count_upper_bound).toBe(true);
  expect(metadata.event_count_lower_bound).toBe(false);
  expect(metadata.event_count_identity_omitted).toBe(false);
  expect(metadata.limitations.join(" ")).toContain(
    "event_count can be an upper bound",
  );
});

it("reports a single tail event split into runs as an upper bound, not a lower bound", async () => {
  const lines = Array.from({ length: 4096 }, (_unused, index) =>
    record("SYSCALL", 1700000000, 100, 1000 + index, "success=yes"),
  );
  lines.push(
    record("SYSCALL", 1700000000, 200, 5000, "success=yes"),
    record("SYSCALL", 1700000000, 100, 1000, "success=yes"),
    record("EXECVE", 1700000000, 200, 5000, "argc=1 a0=whoami"),
  );
  const inventory = await inventoryArtifact(
    await writeLog("audit.log", `${lines.join("\n")}\n`),
  );
  const metadata = inventory.occurrences[0]?.format_metadata;
  if (metadata?.kind !== "auditd-log")
    throw new Error("Expected auditd-log metadata");
  expect(metadata.event_count_upper_bound).toBe(true);
  expect(metadata.event_count_lower_bound).toBe(false);
  expect(metadata.event_count).toBe(4098);
  expect(metadata.events[0]?.interleaved).toBe(true);
  expect(metadata.interleaved_event_count).toBe(1);
  expect(metadata.events[0]?.duplicate_record_count).toBe(1);
  expect(metadata.duplicate_record_count).toBe(1);
  const retained = "the first 4096 distinct events in file order";
  expect(inventory.limitations).toContainEqual(
    expect.stringContaining(`checks cover only ${retained}`),
  );
  expect(inventory.limitations).toContainEqual(
    expect.stringContaining(`outside ${retained}`),
  );
});

it("names the type sample omission for a wide event", async () => {
  const wide = Array.from({ length: 18 }, (_unused, index) =>
    record(`T${String(index).padStart(2, "0")}`, 1700000000, 100, 1000, "x=1"),
  );
  const metadata = await metadataOf(`${wide.join("\n")}\n`);
  expect(metadata.events[0]?.record_count).toBe(18);
  expect(metadata.events[0]?.record_types).toHaveLength(16);
  expect(metadata.events[0]?.record_types_omitted).toBe(2);
  expect(metadata.limitations.join(" ")).toContain(
    "record_types_omitted counts the omitted type names",
  );
});

it("stops retaining record digests within one event and says so", async () => {
  const eventLines = Array.from(
    { length: AUDITD_RETAINED_RECORD_LIMIT + 3 },
    (_unused, index) =>
      record(
        "SYSCALL",
        1700000000,
        100,
        1000,
        `success=yes seq=${String(index)}`,
      ),
  );
  const metadata = await metadataOf(`${eventLines.join("\n")}\n`);
  expect(metadata.duplicate_record_count).toBe(0);
  expect(metadata.limitations.join(" ")).toContain(
    "duplicate_record_count is a lower bound",
  );
});

it("counts omitted type labels once however many records carry them", async () => {
  const capped = Array.from(
    { length: AUDITD_RETAINED_EVENT_TYPE_LIMIT },
    (_unused, index) =>
      record(
        `W${String(index).padStart(2, "0")}`,
        1700000000,
        100,
        1000,
        "x=1",
      ),
  );
  capped.push(
    record("PAST", 1700000000, 100, 1000, "x=1"),
    record("PAST", 1700000000, 100, 1000, "x=2"),
  );
  const metadata = await metadataOf(`${capped.join("\n")}\n`);
  const event = metadata.events[0];
  expect(event?.record_count).toBe(AUDITD_RETAINED_EVENT_TYPE_LIMIT + 2);
  expect(event?.record_types_omitted).toBe(64 - 16 + 1);
  expect(metadata.limitations.join(" ")).toContain(
    "1 event(s) hold types past",
  );
});

it("bounds the whole-file type table once the retained window fills", async () => {
  const lines = Array.from({ length: 4096 }, (_unused, index) =>
    record("SYSCALL", 1700000000, 100, 1000 + index, "success=yes"),
  );
  for (let index = 0; index <= AUDITD_RETAINED_TYPE_LIMIT; index += 1)
    lines.push(
      record(`Z${String(index)}`, 1700000000, 200, 9000 + index, "x=1"),
    );
  const metadata = await metadataOf(`${lines.join("\n")}\n`);
  expect(metadata.record_count).toBe(4096 + AUDITD_RETAINED_TYPE_LIMIT + 1);
  expect(metadata.event_type_counts.length).toBeLessThanOrEqual(
    AUDITD_RETAINED_TYPE_LIMIT + 1,
  );
  expect(metadata.limitations.join(" ")).toContain(
    "event_type_counts omits those types",
  );
});

it("keeps headers that differ only in invalid bytes as distinct events", async () => {
  const lineWith = (nodeSuffix: number): Buffer =>
    Buffer.concat([
      Buffer.from("node=host"),
      Buffer.from([nodeSuffix]),
      Buffer.from(" type=SYSCALL msg=audit(1700000000.100:1000): x=1\n"),
    ]);
  const metadata = await metadataOf(
    Buffer.concat([lineWith(0x80), lineWith(0x81)]),
  );
  expect(metadata.malformed_line_count).toBe(0);
  expect(metadata.event_count).toBe(2);
});

it("bounds the omitted-label set of one event and reports a lower bound", async () => {
  const lines = Array.from(
    {
      length:
        AUDITD_RETAINED_EVENT_TYPE_LIMIT +
        AUDITD_RETAINED_OMITTED_TYPE_LIMIT +
        500,
    },
    (_unused, index) =>
      record(
        `T${String(index).padStart(5, "0")}`,
        1700000000,
        100,
        1000,
        "x=1",
      ),
  );
  const metadata = await metadataOf(`${lines.join("\n")}\n`);
  const event = metadata.events[0]!;
  expect(event.record_count).toBe(lines.length);
  expect(event.record_types_omitted_exact).toBe(false);
  expect(event.record_types_omitted).toBe(
    AUDITD_RETAINED_EVENT_TYPE_LIMIT - 16 + AUDITD_RETAINED_OMITTED_TYPE_LIMIT,
  );
  expect(metadata.limitations.join(" ")).toContain(
    "record_types_omitted is a lower bound",
  );
});

it("reports UTF-8 header text as written and raw bytes when it is not UTF-8", async () => {
  const metadata = await metadataOf(
    Buffer.concat([
      Buffer.from(
        "node=hôte type=SYSCALL msg=audit(1700000000.100:1000): x=1\n",
        "utf8",
      ),
      Buffer.from("node=h"),
      Buffer.from([0xff]),
      Buffer.from(" type=SYSCALL msg=audit(1700000000.101:1001): x=1\n"),
      Buffer.from("échec sans en-tête\n", "utf8"),
    ]),
  );
  const [utf8, invalid] = metadata.events;
  expect(utf8).toMatchObject({
    node: "hôte",
    event_id: "h%C3%B4te 1700000000.100:1000",
  });
  expect(utf8).not.toHaveProperty("node_hex");
  expect(invalid).toMatchObject({
    node_hex: "68ff",
    event_id: "h%FF 1700000000.101:1001",
  });
  expect(metadata.malformed_lines[0]).toMatchObject({
    excerpt: "échec sans en-tête",
  });
  expect(metadata.malformed_lines[0]).not.toHaveProperty("excerpt_hex");
});

it("judges record order within each node rather than across hosts", async () => {
  const metadata = await metadataOf(
    [
      "node=a type=SYSCALL msg=audit(1700000000.007:900): x=1",
      "node=b type=SYSCALL msg=audit(1700000000.007:1): x=1",
      "node=a type=SYSCALL msg=audit(1700000000.007:800): x=1",
    ].join("\n") + "\n",
  );
  expect(metadata.event_count).toBe(3);
  expect(metadata.out_of_order_record_count).toBe(1);
});

it("keeps a record whose opaque body holds a line-separator character", async () => {
  const metadata = await metadataOf(
    [
      record("SYSCALL", 1700000000, 123, 1000, "success=yes"),
      record("USER", 1700000000, 124, 1001, "acct=u\u2028name=odd"),
    ].join("\n"),
  );
  expect(metadata.malformed_line_count).toBe(0);
  expect(metadata.record_count).toBe(2);
  expect(metadata.event_count).toBe(2);
});

it("records trailing bytes when the last line has no newline", async () => {
  const metadata = await metadataOf(
    `line one\n${record("SYSCALL", 1700000000, 123, 1000, "success=yes")}`,
  );
  expect(metadata.line_count).toBe(2);
  expect(metadata.trailing_bytes).toBeGreaterThan(0);
  expect(metadata.event_count).toBe(1);
});

it("samples a bounded window of events while totals cover the whole file", async () => {
  const lines = Array.from({ length: 40 }, (_unused, index) =>
    record("SYSCALL", 1700000000, 100, 1000 + index, "success=yes"),
  );
  const metadata = await metadataOf(`${lines.join("\n")}\n`);
  expect(metadata.event_count).toBe(40);
  expect(metadata.events).toHaveLength(32);
  expect(metadata.omitted_events).toBe(8);
});

it("reports a record header cut before its event identity as truncated", async () => {
  const path = await writeLog(
    "cut-header.log",
    "type=SYSCALL msg=audit(1748451600.321:7",
  );
  const reader = new AuditdLogArtifactReader(path);
  try {
    await expect(
      reader.entries()[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "auditd-log",
      },
    });
  } finally {
    await reader.close();
  }
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "auditd-log",
    },
  });
});

it("keeps complete events when the final auditd header is cut", async () => {
  const tail = "type=SYSCALL msg=audit(1748451600.321:8";
  const metadata = await metadataOf(
    record("SYSCALL", 1748451600, 321, 7, "success=yes") + "\n" + tail,
  );
  expect(metadata.record_count).toBe(1);
  expect(metadata.events.map((event) => event.event_id)).toEqual([
    "1748451600.321:7",
  ]);
  expect(metadata.malformed_lines).toMatchObject([{ line: 2, excerpt: tail }]);
  expect(metadata.trailing_bytes).toBe(tail.length);
});

it.each([
  [
    "a newline-terminated cut header",
    "type=SYSCALL msg=audit(1748451600.321:7\n",
  ],
  [
    "a newline-terminated cut header before a complete record",
    `type=SYSCALL msg=audit(1748451600.321:7\n${record("SYSCALL", 1748451600, 321, 8, "success=yes")}\n`,
  ],
])("recognizes an auditd log whose first line is %s", async (_label, text) => {
  expect(classifyArtifactBytesAtPath("audit.log", Buffer.from(text))).toEqual({
    kind: "resource",
    format: "auditd-log",
  });
});

it("does not treat the end of the classification probe as an auditd line boundary", () => {
  const suffix = " msg=audit(1748451600.321:7";
  const type = "X".repeat(
    ARTIFACT_CLASSIFICATION_PREFIX_BYTES - "type=".length - suffix.length,
  );
  const prefix = Buffer.from(`type=${type}${suffix}`);
  const file = Buffer.concat([prefix, Buffer.from(" malformed remainder\n")]);
  expect(
    classifyArtifactBytesAtPath("audit.log", prefix, file.length),
  ).toMatchObject({ format: "file" });
});

it("rejects a log that holds only a newline-terminated cut header", async () => {
  const path = await writeLog(
    "only-cut-header.log",
    "type=SYSCALL msg=audit(1748451600.321:7\n",
  );
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "malformed",
    parseFailure: { kind: "malformed", format: "auditd-log" },
  });
});

it("keeps later records and reports unknown coverage after a cut first header", async () => {
  const path = await writeLog(
    "cut-first-header.log",
    `type=SYSCALL msg=audit(1748451600.321:7\n${record("SYSCALL", 1748451600, 321, 8, "success=yes")}\n`,
  );
  const inventory = await inventoryArtifact(path);
  expect(inventory.manifest.root_format).toBe("auditd-log");
  expect(inventory.coverage.status).toBe("unknown");
  expect(inventory.limitations).toContainEqual(
    expect.stringMatching(/1 line\(s\) are not auditd records/iu),
  );
});

it.each(["123:7", "123.:7", "123)", "123.4:9\n"])(
  "reports %j as malformed where a complete header cannot be recovered",
  async (suffix) => {
    await expect(
      metadataOf("type=SYSCALL msg=audit(" + suffix),
    ).rejects.toMatchObject({
      reason: "malformed",
    });
  },
);

it("refuses a file with no auditd record as malformed", async () => {
  const reader = closedAfterTest(
    new AuditdLogArtifactReader(
      await writeLog("notes.txt", "just some text\nand more text\n"),
    ),
  );
  const first = reader.entries()[Symbol.asyncIterator]().next();
  await expect(first).rejects.toBeInstanceOf(ArtifactReaderFailure);
  await expect(first).rejects.toMatchObject({ reason: "malformed" });
});

it("bounds retained event state and reports the window in its limitations", async () => {
  const lines = Array.from({ length: 5000 }, (_unused, index) =>
    record("SYSCALL", 1700000000, 100, 1000 + index, "success=yes"),
  );
  const metadata = await metadataOf(`${lines.join("\n")}\n`);
  expect(metadata.event_count).toBe(5000);
  expect(metadata.events).toHaveLength(32);
  expect(metadata.omitted_events).toBe(4968);
});

it("reports cancellation requested from the coverage callback", async () => {
  const reader = closedAfterTest(
    new AuditdLogArtifactReader(
      await writeLog("audit.log", `${EXECUTION_EVENT}\n`),
    ),
  );
  const controller = new AbortController();
  const entries = reader
    .entries(controller.signal, {
      onCoverage: () => controller.abort(),
    })
    [Symbol.asyncIterator]();
  await expect(entries.next()).rejects.toMatchObject({ reason: "cancelled" });
});

it("reports no members to open", async () => {
  const reader = new AuditdLogArtifactReader(
    await writeLog("audit.log", `${EXECUTION_EVENT}\n`),
  );
  await expect(
    reader.open({
      path: "audit.log",
      kind: "file",
      declaredSize: null,
      compressedSize: null,
      executable: false,
      encrypted: false,
      byteOffset: null,
      declaredIntegrity: null,
      unpacked: false,
      limitations: [],
      adapterKey: "root",
    }),
  ).rejects.toBeInstanceOf(ArtifactReaderFailure);
  await reader.close();
});

it("refuses a log above the selected file size and reads it at the measured size", async () => {
  const text = `${record("CWD", 1700000000, 123, 1000, 'cwd="/root"')}\n`;
  const path = await writeLog("audit.log", text);
  const size = Buffer.byteLength(text);
  const inspect = async (file_bytes: number) => {
    const reader = new AuditdLogArtifactReader(path, undefined, { file_bytes });
    try {
      await collectEntriesWithCoverage(reader);
      return reader.formatMetadata();
    } finally {
      await reader.close();
    }
  };
  await expect(inspect(size - 1)).rejects.toMatchObject({
    reason: "limit",
    boundary: "file-size",
    readerLimit: {
      parameter: "artifact_limits.auditd_log.file_bytes",
      effective_value: size - 1,
      required_value: size,
      maximum: Number.MAX_SAFE_INTEGER,
      applies_at: "next_operation",
      can_increase: true,
    },
  });
  expect(await inspect(size)).toMatchObject({ line_count: 1 });
});
