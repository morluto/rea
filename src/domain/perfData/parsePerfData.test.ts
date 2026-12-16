import { describe, expect, it } from "vitest";
import {
  PERF_DATA_DEFAULT_MAX_IDENTIFIERS,
  PERF_DATA_MAX_EVENTS,
  perfDataSchema,
} from "./perfData.js";
import { parsePerfData } from "./parsePerfData.js";
import type { PerfData } from "./perfData.js";
import {
  PERF_ATTR_BYTES,
  PERF_HEADER_BYTES,
  PERF_HEADER_BYTES_WITHOUT_FEATURES,
  PERF_STRIDE,
  buildPerfRecording,
  perfEntry,
} from "../../../tests/fixtures/perfData.js";

const artifact = {
  path: "/artifacts/perf.data",
  sha256: "a".repeat(64),
  bytes: 0,
};

const parse = (bytes: Buffer, options = {}) =>
  parsePerfData(
    bytes,
    { ...artifact, bytes: bytes.length },
    {
      maxEvents: 100,
      maxIdentifiers: PERF_DATA_DEFAULT_MAX_IDENTIFIERS,
      ...options,
    },
  );

const parsed = (bytes: Buffer, options = {}): PerfData => {
  const result = parse(bytes, options);
  if (!result.ok) throw new Error("expected a parsed recording");
  return result.value;
};

describe("parsePerfData", () => {
  it("inventories the header and event attributes", () => {
    const archive = parsed(buildPerfRecording());
    expect(archive.format).toBe("perf-data");
    expect(archive.file_header.byte_order).toBe("little-endian");
    expect(archive.file_header.header_bytes).toBe(PERF_HEADER_BYTES);
    expect(archive.file_header.attribute_bytes).toBe(PERF_STRIDE);
    expect(archive.file_header.feature_bitmap).toBe("present");
    expect(archive.events).toHaveLength(1);
    expect(archive.events[0]).toMatchObject({
      type: 0,
      config: 0,
      sample_period: 1000,
      sample_freq: false,
      attr_bytes: PERF_ATTR_BYTES,
      ids: [7],
    });
    expect(archive.summary).toEqual({
      events: 1,
      identifiers: 1,
      identifiers_present: true,
      diagnostics: 0,
    });
    expect(archive.diagnostics).toEqual([]);
    expect(archive.source_coverage.status).toBe("complete-within-scope");
  });
});

describe("parsePerfData event attributes", () => {
  it("keeps each event's sampling settings rather than summarising them", () => {
    const archive = parsed(
      buildPerfRecording({
        entries: [
          perfEntry({ type: 0, config: 0, samplePeriod: 4000, ids: [11] }),
          perfEntry({
            type: 1,
            config: 1,
            samplePeriod: 99,
            freq: true,
            ids: [12],
          }),
        ],
      }),
    );
    expect(archive.events.map((event) => event.ordinal)).toEqual([0, 1]);
    expect(archive.events.map((event) => [event.type, event.config])).toEqual([
      [0, 0],
      [1, 1],
    ]);
    // A frequency is not a period: the flag is what makes the unit explicit.
    expect(archive.events.map((event) => event.sample_period)).toEqual([
      4000, 99,
    ]);
    expect(archive.events.map((event) => event.sample_freq)).toEqual([
      false,
      true,
    ]);
    expect(archive.summary.identifiers).toBe(2);
  });

  it("reports every identifier of a multi-group event", () => {
    const archive = parsed(
      buildPerfRecording({ entries: [perfEntry({ ids: [21, 22, 23] })] }),
    );
    expect(archive.events[0]?.ids).toEqual([21, 22, 23]);
    expect(archive.summary.identifiers).toBe(3);
  });

  it("reads a big-endian recording and states the order", () => {
    const archive = parsed(buildPerfRecording({ little: false }));
    expect(archive.file_header.byte_order).toBe("big-endian");
    expect(archive.events[0]?.sample_period).toBe(1000);
    expect(archive.events[0]?.ids).toEqual([7]);
  });

  it("conforms to the published schema", () => {
    expect(perfDataSchema.safeParse(parsed(buildPerfRecording())).success).toBe(
      true,
    );
  });
});

describe("parsePerfData rejection diagnostics", () => {
  it("rejects a file without the magic instead of guessing", () => {
    const archive = parsed(Buffer.from("not a perf recording"));
    expect(archive.events).toEqual([]);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "not-a-perf-data-file" }),
    ]);
    expect(archive.source_coverage.status).toBe("partial");
    // The spec requires a null header for a non-perf file: nothing about the
    // byte order, extents or feature bitmap was observed, so none is published.
    expect(archive.file_header).toEqual({
      magic: null,
      byte_order: null,
      header_bytes: null,
      attribute_bytes: null,
      feature_bitmap: null,
    });
  });

  it("reports a file cut short inside the magic as truncated, not as another format", () => {
    // Every byte present matches the magic, so the file is a damaged recording
    // rather than unrelated input.
    const archive = parsed(Buffer.from("PERFI", "latin1"));
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "truncated-header" }),
    ]);
    expect(archive.diagnostics.map(({ code }) => code)).not.toContain(
      "not-a-perf-data-file",
    );
  });

  it("still rejects a short file that diverges from the magic", () => {
    const archive = parsed(Buffer.from("PERFINE", "latin1"));
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "not-a-perf-data-file" }),
    ]);
  });

  it("reports a header shorter than the fixed layout", () => {
    const archive = parsed(buildPerfRecording().subarray(0, 0x40));
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "truncated-header" }),
    ]);
  });

  it("names a missing size field as truncation, not an unsafe value", () => {
    // Valid magic, but the file stops inside the size field, so no size was
    // ever written. Reporting an over-long size here would name a value the
    // file does not contain.
    const archive = parsed(buildPerfRecording().subarray(0, 0x0c));
    const messages = archive.diagnostics.map(({ message }) => message);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "truncated-header" }),
    ]);
    expect(messages.join("\n")).not.toContain("MAX_SAFE_INTEGER");
  });

  it("still names an over-long size field as unrepresentable when it is present", () => {
    const bytes = buildPerfRecording();
    bytes.writeBigUInt64LE(0xffffffffffffffffn, 0x08);
    const archive = parsed(bytes);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "unsupported-header" }),
    ]);
    expect(archive.diagnostics[0]?.message).toContain("MAX_SAFE_INTEGER");
  });

  it("distinguishes a complete unsupported header from missing bytes", () => {
    const archive = parsed(buildPerfRecording({ headerBytes: 112 }));
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "unsupported-header" }),
    ]);
  });

  it.each(["descriptor", "payload"] as const)(
    "keeps feature %s bytes out of the identifier inventory",
    (range) => {
      const recording = buildPerfRecording();
      const table = Buffer.alloc(16);
      const payload = Buffer.alloc(8);
      const tableOffset = recording.length;
      const payloadOffset = tableOffset + table.length;
      table.writeBigUInt64LE(BigInt(payloadOffset));
      table.writeBigUInt64LE(BigInt(payload.length), 8);
      recording.writeUInt8(1 << 3, PERF_HEADER_BYTES_WITHOUT_FEATURES);
      const extended = Buffer.concat([recording, table, payload]);
      expect(parsed(extended).events[0]?.ids).toEqual([7]);

      extended.writeBigUInt64LE(
        BigInt(range === "descriptor" ? tableOffset : payloadOffset),
        PERF_HEADER_BYTES + PERF_STRIDE - 16,
      );
      const archive = parsed(extended);
      expect(archive.events[0]?.ids).toEqual([]);
      expect(archive.summary.identifiers_present).toBe(false);
      expect(archive.diagnostics.map(({ code }) => code)).toEqual([
        "invalid-ids-section",
      ]);
    },
  );

  it.each(["descriptor", "payload"] as const)(
    "keeps feature %s bytes out of the event inventory",
    (range) => {
      const recording = buildPerfRecording();
      recording.writeUInt8(1 << 3, PERF_HEADER_BYTES_WITHOUT_FEATURES);
      const table = Buffer.alloc(16);
      const contents = Buffer.alloc(PERF_STRIDE);
      const present = Buffer.concat([recording, table, contents]);
      if (range === "descriptor") {
        present.writeBigUInt64LE(BigInt(recording.length), 0x18);
      } else {
        present.writeBigUInt64LE(BigInt(PERF_HEADER_BYTES), recording.length);
        present.writeBigUInt64LE(BigInt(PERF_STRIDE), recording.length + 8);
      }
      const archive = parsed(present);
      expect(archive.events).toEqual([]);
      expect(archive.summary.identifiers_present).toBe(false);
      expect(archive.source_coverage.status).toBe("partial");
      expect(archive.diagnostics).toEqual([
        expect.objectContaining({
          code: "attribute-section-overlap",
          message: expect.stringContaining("feature"),
        }),
      ]);
    },
  );

  it("does not inventory contested attributes when the feature table is missing", () => {
    const bytes = buildPerfRecording();
    bytes.writeUInt8(1 << 3, PERF_HEADER_BYTES_WITHOUT_FEATURES);
    const archive = parsed(bytes);
    expect(archive.events).toEqual([]);
    expect(archive.source_coverage.status).toBe("partial");
    expect(archive.diagnostics.map(({ code }) => code)).toEqual([
      "invalid-feature-section",
    ]);
  });

  it("accepts the pre-feature-bitmap header as absent rather than truncated", () => {
    const archive = parsed(
      buildPerfRecording({ headerBytes: PERF_HEADER_BYTES_WITHOUT_FEATURES }),
    );
    expect(archive.file_header.feature_bitmap).toBe("absent");
    expect(archive.events).toHaveLength(1);
    expect(archive.diagnostics).toEqual([]);
  });

  it("stops at the event allowance and says so", () => {
    const archive = parsed(
      buildPerfRecording({
        entries: [
          perfEntry({ ids: [1] }),
          perfEntry({ ids: [2] }),
          perfEntry({ ids: [3] }),
        ],
      }),
      { maxEvents: 2 },
    );
    expect(archive.events).toHaveLength(2);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({
        code: "event-limit-reached",
        // AGENTS.md: the control that stopped work carries its bound and the
        // recovery, so a caller can tell that raising max_events finishes this.
        limit: {
          control_kind: "parameter",
          parameter: "max_events",
          effective_value: 2,
          unit: "count",
          minimum: 1,
          maximum: PERF_DATA_MAX_EVENTS,
          default_value: PERF_DATA_MAX_EVENTS,
          applies_at: "next_call",
        },
      }),
    ]);
    expect(archive.source_coverage.status).toBe("partial");
    // The third entry's ids were never read, so the retained count is a prefix
    // and the summary must not claim the recording's identifiers are present.
    expect(archive.summary.identifiers).toBe(2);
    expect(archive.summary.identifiers_present).toBe(false);
  });

  it("rejects an attribute section past the end of the file", () => {
    const bytes = buildPerfRecording();
    // `attrs.offset` is at 0x18; move it past the file without moving the data.
    bytes.writeBigUInt64LE(BigInt(bytes.length + 4096), 0x18);
    const archive = parsed(bytes);
    expect(archive.events).toEqual([]);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "invalid-attribute-section" }),
    ]);
  });

  it("reports ids that are not a whole number of in-file identifiers", () => {
    const bytes = buildPerfRecording();
    bytes.writeBigUInt64LE(7n, PERF_HEADER_BYTES + PERF_ATTR_BYTES + 8);
    const archive = parsed(bytes);
    expect(archive.events[0]?.ids).toEqual([]);
    expect(archive.summary.identifiers_present).toBe(false);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "invalid-ids-section", ordinal: 0 }),
    ]);
  });

  it("keeps every admitted event diagnostic and the reason the walk stopped", () => {
    const maxEvents = 10_001;
    const bytes = buildPerfRecording({
      entries: Array.from({ length: maxEvents + 1 }, () => perfEntry()),
    });
    for (let i = 0; i < maxEvents; i++)
      bytes.writeBigUInt64LE(
        7n,
        PERF_HEADER_BYTES + i * PERF_STRIDE + PERF_ATTR_BYTES + 8,
      );

    const archive = parsed(bytes, { maxEvents });
    expect(archive.summary).toMatchObject({
      events: maxEvents,
      diagnostics: maxEvents + 1,
      identifiers_present: false,
    });
    expect(archive.diagnostics.at(-2)).toMatchObject({
      code: "invalid-ids-section",
      ordinal: maxEvents - 1,
    });
    expect(archive.diagnostics.at(-1)).toMatchObject({
      code: "event-limit-reached",
      limit: { parameter: "max_events", effective_value: maxEvents },
    });
  });

  it("reports ids declared past the end of the file", () => {
    const bytes = buildPerfRecording();
    bytes.writeBigUInt64LE(
      BigInt(bytes.length + 8),
      PERF_HEADER_BYTES + PERF_ATTR_BYTES,
    );
    const archive = parsed(bytes);
    expect(archive.events[0]?.ids).toEqual([]);
    expect(archive.summary.identifiers_present).toBe(false);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "invalid-ids-section", ordinal: 0 }),
    ]);
  });

  it("rejects ids that point into a section the header already owns", () => {
    // The ids extent here lands on the attribute section, so decoding it would
    // publish attribute bytes as identifiers. An entry may share one ids extent
    // with another entry, but not a range another section owns.
    const bytes = buildPerfRecording();
    bytes.writeBigUInt64LE(
      BigInt(PERF_HEADER_BYTES),
      PERF_HEADER_BYTES + PERF_ATTR_BYTES,
    );
    const archive = parsed(bytes);
    expect(archive.events[0]?.ids).toEqual([]);
    expect(archive.summary.identifiers_present).toBe(false);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "invalid-ids-section", ordinal: 0 }),
    ]);
  });

  it("marks the inventory incomplete when an ids section cannot be located", () => {
    const bytes = buildPerfRecording();
    // An offset above the safe-integer range is unreadable, not absent: the
    // group still owns identifiers this pass never saw.
    bytes.writeBigUInt64LE(
      0xffffffffffffffffn,
      PERF_HEADER_BYTES + PERF_ATTR_BYTES,
    );
    const archive = parsed(bytes);
    expect(archive.events[0]?.ids).toEqual([]);
    expect(archive.summary.identifiers_present).toBe(false);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "invalid-ids-section", ordinal: 0 }),
    ]);
  });

  it("rejects an attribute that declares less than a usable event", () => {
    const bytes = buildPerfRecording();
    bytes.writeUInt32LE(8, PERF_HEADER_BYTES + 0x04);
    const archive = parsed(bytes);
    expect(archive.events).toEqual([]);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "unsupported-attribute-size" }),
    ]);
  });
});

describe("parsePerfData section accounting", () => {
  it("reports a header overlap as the header's fault, not the data extent's", () => {
    const bytes = buildPerfRecording();
    // Point the attribute extent at bytes inside the file header while the data
    // extent stays disjoint: only the header rule is broken.
    bytes.writeBigUInt64LE(BigInt(PERF_HEADER_BYTES - 8), 0x18);
    const archive = parsed(bytes);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "header-attribute-overlap" }),
    ]);
    expect(archive.diagnostics.map(({ code }) => code)).not.toContain(
      "attribute-section-overlap",
    );
  });

  it("keeps an unrepresentable attribute stride unknown instead of zero", () => {
    const bytes = buildPerfRecording();
    bytes.writeBigUInt64LE(0xffffffffffffffffn, 0x10);
    const archive = parsed(bytes);
    expect(archive.file_header.attribute_bytes).toBeNull();
    expect(archive.events).toEqual([]);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "unsafe-attribute-size" }),
    ]);
  });

  it("reports an explicitly empty attribute section as complete", () => {
    const bytes = buildPerfRecording({ entries: [] });
    const archive = parsed(bytes);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "empty-attribute-section" }),
    ]);
    // Nothing was left unexamined, so the informational diagnostic must not
    // present a fully read empty inventory as partial.
    expect(archive.summary.identifiers_present).toBe(true);
    expect(archive.source_coverage.status).toBe("complete-within-scope");
  });

  it("reports a malformed stride even when the attribute section is empty", () => {
    const bytes = buildPerfRecording({ entries: [], attrBytes: 8 });
    const archive = parsed(bytes);
    // An empty section alone leaves scope complete, so a stride that cannot
    // hold an entry has to be reported on its own or the malformed header
    // reads as a legitimate empty recording.
    expect(archive.diagnostics.map(({ code }) => code)).toEqual(
      expect.arrayContaining([
        "unsupported-attribute-size",
        "empty-attribute-section",
      ]),
    );
    expect(archive.source_coverage.status).not.toBe("complete-within-scope");
  });

  it("marks the id inventory incomplete when a rejected stride blocks the walk", () => {
    const bytes = buildPerfRecording({ attrBytes: 8 });
    const archive = parsed(bytes);
    // The section holds entries the walk never reached, so a `true` flag here
    // would publish an unread inventory as a complete empty one.
    expect(archive.events).toEqual([]);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "unsupported-attribute-size" }),
    ]);
    expect(archive.summary.identifiers_present).toBe(false);
    expect(archive.source_coverage.status).not.toBe("complete-within-scope");
  });

  it("reports a finite unusable stride before a rejected attribute extent", () => {
    const bytes = buildPerfRecording({ attrBytes: 8 });
    // Point the attribute extent at a range inside the file header, which is
    // rejected before the walk: the stride is still a header fact the report
    // has to state.
    bytes.writeBigUInt64LE(BigInt(PERF_HEADER_BYTES - 8), 0x18);
    const archive = parsed(bytes);
    expect(archive.events).toEqual([]);
    expect(archive.file_header.attribute_bytes).toBe(24);
    expect(archive.diagnostics.map(({ code }) => code)).toEqual(
      expect.arrayContaining([
        "unsupported-attribute-size",
        "header-attribute-overlap",
      ]),
    );
    expect(archive.source_coverage.status).not.toBe("complete-within-scope");
  });

  it("keeps readable attributes when a nonempty event-types section is past EOF", () => {
    const bytes = buildPerfRecording();
    bytes.writeBigUInt64LE(0xffffffffffffffffn, 0x38);
    bytes.writeBigUInt64LE(16n, 0x40);
    const archive = parsed(bytes);
    expect(archive.events).toHaveLength(1);
    expect(archive.summary.identifiers_present).toBe(true);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "unsafe-section-extent" }),
    ]);
    expect(archive.source_coverage.status).not.toBe("complete-within-scope");
  });

  it("keeps readable attributes when an empty event-types offset is unrepresentable", () => {
    const bytes = buildPerfRecording();
    // A serialized zero size owns no bytes, so an unrepresentable offset cannot
    // create an overlap; dropping the whole attribute walk would state less
    // than the file does.
    bytes.writeBigUInt64LE(0xffffffffffffffffn, 0x38);
    bytes.writeBigUInt64LE(0n, 0x40);
    const archive = parsed(bytes);
    expect(archive.diagnostics.map(({ code }) => code)).toContain(
      "unsafe-section-extent",
    );
    expect(archive.events).toHaveLength(1);
    expect(archive.summary.identifiers_present).toBe(true);
  });

  it("reports an unrepresentable stride even when the attribute extent is rejected", () => {
    const bytes = buildPerfRecording();
    // The stride is a header fact of its own; a rejected attribute extent must
    // not hide that the recorded value cannot be represented.
    bytes.writeBigUInt64LE(0xffffffffffffffffn, 0x10);
    bytes.writeBigUInt64LE(5_000_000n, 0x18);
    bytes.writeBigUInt64LE(100n, 0x20);
    const archive = parsed(bytes);
    expect(archive.file_header.attribute_bytes).toBeNull();
    expect(archive.diagnostics.map(({ code }) => code)).toEqual(
      expect.arrayContaining([
        "unsafe-attribute-size",
        "invalid-attribute-section",
      ]),
    );
  });

  it("treats a zero-length data extent as empty rather than overlapping", () => {
    const bytes = buildPerfRecording();
    // A zero-size data section that starts inside the attribute extent owns no
    // bytes, so it cannot conflict with the attributes that do.
    bytes.writeBigUInt64LE(BigInt(PERF_HEADER_BYTES), 0x28);
    bytes.writeBigUInt64LE(0n, 0x30);
    const archive = parsed(bytes);
    expect(archive.diagnostics.map(({ code }) => code)).not.toContain(
      "attribute-section-overlap",
    );
    expect(archive.events).toHaveLength(1);
    expect(archive.summary.identifiers_present).toBe(true);
  });

  it.each([0, 8])(
    "preserves event attributes for %i bytes of data beyond the safe offset range",
    (size) => {
      const bytes = buildPerfRecording();
      bytes.writeBigUInt64LE(BigInt(bytes.length + 1), 0x28);
      bytes.writeBigUInt64LE(BigInt(size), 0x30);
      expect(parsed(bytes).events[0]?.ids).toEqual([7]);
      bytes.writeBigUInt64LE(2n ** 53n, 0x28);
      const archive = parsed(bytes);
      expect(archive.events[0]?.ids).toEqual([7]);
      expect(archive.data_section).toEqual({
        offset: null,
        size,
        within_file: false,
      });
      expect(archive.summary.identifiers_present).toBe(true);
      expect(archive.diagnostics.map(({ code }) => code)).toEqual([
        "unsafe-section-extent",
      ]);
      expect(archive.source_coverage.status).toBe("partial");
      expect(perfDataSchema.safeParse(archive).success).toBe(true);

      // A feature table starts at the end of data, even when data is empty.
      bytes.writeUInt8(1, PERF_HEADER_BYTES_WITHOUT_FEATURES);
      const contested = parsed(bytes);
      expect(contested.events).toEqual([]);
      expect(contested.summary.identifiers_present).toBe(false);
      expect(contested.diagnostics.map(({ code }) => code)).toContain(
        "invalid-feature-section",
      );
    },
  );

  it("keeps an empty IDs declaration complete when its offset is unsafe", () => {
    const bytes = buildPerfRecording({
      little: false,
      entries: [perfEntry({ ids: [] }), perfEntry({ ids: [42] })],
    });
    bytes.writeBigUInt64BE(
      0xffffffffffffffffn,
      PERF_HEADER_BYTES + PERF_ATTR_BYTES,
    );
    const archive = parsed(bytes);
    expect(archive.summary).toMatchObject({
      identifiers: 1,
      identifiers_present: true,
    });
    expect(archive.events.map(({ ids }) => ids)).toEqual([[], [42]]);
    expect(archive.events[0]?.ids_section).toEqual({
      offset: null,
      size: 0,
      within_file: false,
    });
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "invalid-ids-section", ordinal: 0 }),
    ]);
    expect(archive.source_coverage.status).toBe("partial");
    expect(perfDataSchema.safeParse(archive).success).toBe(true);
  });

  it("keeps a known empty attribute inventory when its offset is unsafe", () => {
    const bytes = buildPerfRecording({ entries: [] });
    bytes.writeBigUInt64LE(0xffffffffffffffffn, 0x18);
    const archive = parsed(bytes);
    expect(archive.attribute_section).toEqual({
      offset: null,
      size: 0,
      within_file: false,
    });
    expect(archive.data_section.size).toBe(8);
    expect(archive.summary).toMatchObject({
      events: 0,
      identifiers_present: true,
    });
    expect(archive.diagnostics.map(({ code }) => code)).toContain(
      "unsafe-section-extent",
    );
  });

  it.each([0, 8])(
    "keeps readable attributes for a %i-byte feature payload beyond the safe offset range",
    (size) => {
      const recording = buildPerfRecording();
      recording.writeUInt8(1, PERF_HEADER_BYTES_WITHOUT_FEATURES);
      const descriptor = Buffer.alloc(16);
      descriptor.writeBigUInt64LE(BigInt(recording.length + 17));
      descriptor.writeBigUInt64LE(BigInt(size), 8);
      expect(
        parsed(Buffer.concat([recording, descriptor])).events[0]?.ids,
      ).toEqual([7]);
      descriptor.writeBigUInt64LE(2n ** 53n);
      const archive = parsed(Buffer.concat([recording, descriptor]));
      expect(archive.events[0]?.ids).toEqual([7]);
      expect(archive.summary.identifiers_present).toBe(true);
      expect(archive.source_coverage.status).toBe("partial");
      expect(archive.diagnostics.map(({ code }) => code)).toEqual([
        "invalid-feature-section",
      ]);
    },
  );

  it("does not suppress a later feature payload that owns attribute bytes", () => {
    const recording = buildPerfRecording();
    recording.writeUInt8(3, PERF_HEADER_BYTES_WITHOUT_FEATURES);
    const descriptors = Buffer.alloc(32);
    descriptors.writeBigUInt64LE(2n ** 53n);
    descriptors.writeBigUInt64LE(8n, 8);
    descriptors.writeBigUInt64LE(BigInt(PERF_HEADER_BYTES), 16);
    descriptors.writeBigUInt64LE(8n, 24);
    const archive = parsed(Buffer.concat([recording, descriptors]));
    expect(archive.events).toEqual([]);
    expect(archive.summary.identifiers_present).toBe(false);
    expect(archive.diagnostics.map(({ code }) => code)).toEqual([
      "invalid-feature-section",
      "attribute-section-overlap",
    ]);
  });

  it("uses the start of an oversized extent to distinguish disjoint and contested data", () => {
    const bytes = buildPerfRecording();
    bytes.writeBigUInt64LE(2n ** 53n, 0x30);
    bytes.writeBigUInt64LE(BigInt(bytes.length), 0x28);
    const archive = parsed(bytes);
    expect(archive.events[0]?.ids).toEqual([7]);
    expect(archive.data_section).toEqual({
      offset: bytes.length,
      size: null,
      within_file: false,
    });
    expect(archive.diagnostics.map(({ code }) => code)).toEqual([
      "unsafe-section-extent",
    ]);
    bytes.writeBigUInt64LE(BigInt(PERF_HEADER_BYTES), 0x28);
    expect(parsed(bytes).events).toEqual([]);
  });

  it.each([
    ["data", 0x28],
    ["event-types", 0x38],
    ["feature", null],
  ] as const)(
    "keeps the event when an oversized %s range only overlaps its IDs",
    (_, headerField) => {
      const recording = buildPerfRecording();
      // The feature descriptor follows data, after the original recording.
      const field = headerField ?? recording.length;
      const bytes =
        headerField === null
          ? Buffer.concat([recording, Buffer.alloc(16)])
          : recording;
      if (headerField === null)
        bytes.writeUInt8(1, PERF_HEADER_BYTES_WITHOUT_FEATURES);
      bytes.writeBigUInt64LE(BigInt(PERF_HEADER_BYTES + PERF_STRIDE), field);
      bytes.writeBigUInt64LE(2n ** 53n, field + 8);

      const archive = parsed(bytes);
      expect(archive.events[0]?.ids).toEqual([]);
      expect(archive.summary.identifiers_present).toBe(false);
      expect(archive.diagnostics.at(-1)).toMatchObject({
        code: "invalid-ids-section",
        ordinal: 0,
      });
    },
  );

  it("retains disjoint events and identifiers when the data size exceeds a safe integer", () => {
    const bytes = buildPerfRecording();
    bytes.writeBigUInt64LE(0xffffffffffffffffn, 0x30);
    const archive = parsed(bytes);
    expect(archive.events[0]?.ids).toEqual([7]);
    expect(archive.summary.identifiers_present).toBe(true);
    expect(archive.data_section).toEqual({
      offset: PERF_HEADER_BYTES + PERF_STRIDE + 8,
      size: null,
      within_file: false,
    });
    expect(archive.source_coverage.status).toBe("partial");
    expect(perfDataSchema.safeParse(archive).success).toBe(true);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "unsafe-section-extent" }),
    ]);
  });

  it("applies and reports a caller-selected total for identifiers across groups", () => {
    const bytes = buildPerfRecording({
      entries: [
        perfEntry({ ids: [7, 8] }),
        perfEntry({ ids: [9, 10] }),
        perfEntry({ ids: [11] }),
      ],
    });
    const partial = parsed(bytes, { maxIdentifiers: 3 });
    expect(
      partial.events.map(({ ids, ids_truncated }) => [ids, ids_truncated]),
    ).toEqual([
      [[7, 8], false],
      [[9], true],
      [[], true],
    ]);
    expect(partial.summary).toMatchObject({
      identifiers: 3,
      identifiers_present: false,
    });
    expect(partial.diagnostics).toEqual([
      expect.objectContaining({
        code: "identifier-inventory-truncated",
        limit: expect.objectContaining({
          parameter: "max_identifiers",
          effective_value: 3,
        }),
      }),
    ]);
    expect(partial.source_coverage.status).toBe("partial");
    const complete = parsed(bytes, { maxIdentifiers: 5 });
    expect(complete.summary).toMatchObject({
      identifiers: 5,
      identifiers_present: true,
    });
    expect(complete.source_coverage.status).toBe("complete-within-scope");
  });
});

describe("parsePerfData attribute widths", () => {
  it("reads the id descriptor at the end of the entry stride", () => {
    // Keep the normal stride and shrink only the declared `perf_event_attr.size`.
    // Shrinking `attrBytes` shrinks the stride with it, so the descriptor sits at
    // the same offset either way and the case cannot tell the two apart.
    const bytes = buildPerfRecording();
    bytes.writeUInt32LE(64, PERF_HEADER_BYTES + 0x04);
    const archive = parsed(bytes);
    expect(archive.file_header.attribute_bytes).toBe(PERF_STRIDE);
    expect(archive.events[0]?.attr_bytes).toBe(64);
    expect(archive.events[0]?.ids).toEqual([7]);
    expect(archive.diagnostics).toEqual([]);
  });

  it("preserves a 64-bit config and the low freq flag on a big-endian recording", () => {
    const bytes = buildPerfRecording({
      little: false,
      entries: [perfEntry({ config: 1, freq: true })],
    });
    const archive = parsed(bytes);
    expect(archive.events[0]).toMatchObject({
      config: 1,
      sample_freq: true,
    });
  });

  it("reads the freq bit where a big-endian writer puts it, not where the little-endian layout does", () => {
    // `freq` is a C bitfield. A big-endian host writes it at numeric bit 53
    // (0x0020000000000000) and `perf` reorders it with swap_bitfield on read;
    // masking the raw word with 0x400 finds nothing there. The fixture writes
    // the flag bytes verbatim, because its `freq` option encodes the
    // little-endian bit position the parser used to assume.
    const bytes = buildPerfRecording({ little: false });
    bytes.writeBigUInt64BE(0x0020000000000000n, PERF_HEADER_BYTES + 0x28);
    expect(parsed(bytes).events[0]?.sample_freq).toBe(true);
  });

  it("does not mistake the little-endian freq bit for one on a big-endian recording", () => {
    // The mirror image of the case above: a word that sets bit 10 in the
    // big-endian sense leaves the field clear.
    const bytes = buildPerfRecording({ little: false });
    bytes.writeBigUInt64BE(0x0000_0000_0000_0400n, PERF_HEADER_BYTES + 0x28);
    expect(parsed(bytes).events[0]?.sample_freq).toBe(false);
  });

  it("binds an event id to its recording, not only to the attribute offsets", () => {
    // Two recordings can hold the same ordinary attribute layout at the same
    // offsets while being different files, so offsets alone alias their facts.
    const one = buildPerfRecording();
    const other = buildPerfRecording();
    const first = parsePerfData(
      one,
      { ...artifact, sha256: "a".repeat(64), bytes: one.length },
      { maxEvents: 100, maxIdentifiers: PERF_DATA_DEFAULT_MAX_IDENTIFIERS },
    );
    const second = parsePerfData(
      other,
      { ...artifact, sha256: "b".repeat(64), bytes: other.length },
      { maxEvents: 100, maxIdentifiers: PERF_DATA_DEFAULT_MAX_IDENTIFIERS },
    );
    if (!first.ok || !second.ok) throw new Error("expected parsed recordings");
    expect(first.value.events[0]?.file_offset).toBe(
      second.value.events[0]?.file_offset,
    );
    expect(first.value.events[0]?.event_id).not.toBe(
      second.value.events[0]?.event_id,
    );
  });

  it("binds a diagnostic id to its recording as well", () => {
    const truncated = (sha256: string) => {
      const bytes = buildPerfRecording().subarray(0, 16);
      const result = parsePerfData(
        bytes,
        { ...artifact, sha256, bytes: bytes.length },
        { maxEvents: 100, maxIdentifiers: PERF_DATA_DEFAULT_MAX_IDENTIFIERS },
      );
      if (!result.ok) throw new Error("expected a parsed recording");
      return result.value.diagnostics[0]?.diagnostic_id;
    };
    expect(truncated("a".repeat(64))).toBeTruthy();
    expect(truncated("a".repeat(64))).not.toBe(truncated("b".repeat(64)));
  });

  it("binds a diagnostic id to the allowance it was produced under", () => {
    const idAt = (maxEvents: number) => {
      const archive = parsed(
        buildPerfRecording({
          entries: [
            perfEntry({ ids: [1] }),
            perfEntry({ ids: [2] }),
            perfEntry({ ids: [3] }),
          ],
        }),
        { maxEvents },
      );
      // Both runs must actually reach the limit, or the ids below would be two
      // `undefined`s and compare equal no matter what the id contains.
      expect(archive.diagnostics.map((entry) => entry.code)).toEqual([
        "event-limit-reached",
      ]);
      return archive.diagnostics[0]?.diagnostic_id;
    };
    expect(idAt(1)).toBeTruthy();
    // Both runs report the same code at index 0, so the allowance is what
    // keeps the two query-specific facts from sharing an id.
    expect(idAt(1)).not.toBe(idAt(2));
  });

  it("reports an identifier above the safe integer range instead of dropping it silently", () => {
    const bytes = buildPerfRecording({
      entries: [perfEntry({ ids: [1] })],
    });
    // The one id array follows the single attribute entry.
    bytes.writeBigUInt64LE(
      BigInt("18446744073709551615"),
      PERF_HEADER_BYTES + PERF_STRIDE,
    );
    const archive = parsed(bytes);
    expect(archive.events[0]?.ids).toEqual([]);
    expect(archive.summary.identifiers_present).toBe(false);
    expect(archive.source_coverage.status).toBe("partial");
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "unsafe-identifier", ordinal: 0 }),
    ]);
  });

  it("reports an unrepresentable 64-bit config as unknown rather than truncated", () => {
    const bytes = buildPerfRecording();
    bytes.writeBigUInt64LE(
      BigInt("18446744073709551615"),
      PERF_HEADER_BYTES + 0x08,
    );
    expect(parsed(bytes).events[0]?.config).toBe(null);
  });
});

describe("parsePerfData identifier completeness", () => {
  it("does not report an empty, truncated entry as a complete inventory", () => {
    const bytes = buildPerfRecording({
      entries: [perfEntry(), perfEntry({ ids: [7, 8] })],
    });
    // Shrink the attribute section so the second entry cannot fit: its ids are
    // never examined, and the retained list is only a prefix.
    const firstStride = PERF_STRIDE;
    bytes.writeBigUInt64LE(BigInt(firstStride + 8), 0x20);
    const archive = parsed(bytes);
    expect(archive.events).toHaveLength(1);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({
        code: "truncated-event-attribute",
        message: expect.stringContaining(`contains 8 of ${firstStride} bytes`),
      }),
    ]);
    expect(archive.summary.identifiers_present).toBe(false);
  });

  it("does not report a rejected attribute section as a complete inventory", () => {
    const bytes = buildPerfRecording();
    // Point the attribute section past the end of the file: no entry is
    // examined, so the identifier inventory cannot be called complete.
    bytes.writeBigUInt64LE(0xffffn, 0x18);
    const archive = parsed(bytes);
    expect(archive.events).toEqual([]);
    expect(archive.diagnostics).toEqual([
      expect.objectContaining({ code: "invalid-attribute-section" }),
    ]);
    expect(archive.summary.identifiers_present).toBe(false);
  });
});
