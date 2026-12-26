import { describe, expect, it } from "vitest";
import {
  block,
  eventBlock,
  exceptionThrownPayload,
  exceptionThrownType,
  metadataBlock,
  netTrace,
  RUNTIME_PROVIDER,
  sequencePoint,
  stackBlock,
  traceStream,
  u32,
  u64,
  utf16,
} from "../../../tests/fixtures/netTrace.js";
import {
  NETTRACE_MAX_DIAGNOSTICS,
  NETTRACE_MAX_NAME_CHARACTERS,
  NETTRACE_MAX_TRACKED,
  netTraceSchema,
} from "./netTrace.js";
import { parseNetTraceSteps } from "./parseNetTrace.js";

const parse = (
  bytes: Buffer,
  offset = 0,
  maxEvents = 100,
  exceptionPayloadBytes?: number,
) => {
  const steps = parseNetTraceSteps(
    bytes,
    { path: "/t.nettrace", sha256: "a".repeat(64), bytes: bytes.length },
    { offset, maxEvents, exceptionPayloadBytes },
  );
  let step = steps.next();
  while (!step.done) step = steps.next();
  return netTraceSchema.parse(step.value);
};
const codes = (bytes: Buffer) =>
  parse(bytes).diagnostics.map(({ code }) => code);

const runtimeType = metadataBlock([
  { id: 1, provider: RUNTIME_PROVIDER, eventId: 1, keywords: 1n },
]);
const eventsAt = (...sequences: number[]) =>
  eventBlock(sequences.map((sequence) => ({ sequence })));

describe("parseNetTrace", () => {
  it.each([4, 5])("inventories a version %i trace", (version) => {
    const activity = Buffer.from("33221100554477668899aabbccddeeff", "hex");
    const bytes = traceStream(
      [
        metadataBlock([
          {
            id: 1,
            provider: RUNTIME_PROVIDER,
            eventId: 80,
            keywords: 0x8000n,
            opcode: 1,
          },
          {
            id: 2,
            provider: "Microsoft-DotNETCore-SampleProfiler",
            eventId: 0,
            name: "ThreadSample",
          },
        ]),
        stackBlock(),
        eventBlock([
          {
            sequence: 1,
            thread: 2n ** 64n - 1n,
            stack: 1,
            timestamp: 10_001_000n,
            activity,
            payload: Buffer.from("payload"),
          },
          { metadataId: 2, sequence: 2, timestamp: 10_002_000n },
        ]),
        sequencePoint([[7n, 2]]),
      ],
      { version },
    );
    const trace = parse(bytes);
    expect(trace.format_version).toEqual({ major: version, minor: null });
    expect(trace.recording).toEqual({
      recorded_process_id: 4321,
      pointer_bytes: 8,
      processors: 12,
      expected_cpu_sampling_rate: 1_000_000,
      sync_time_utc: "2026-12-22T10:20:30.400Z",
      sync_timestamp: "1000",
      timestamp_frequency_hz: "10000000",
    });
    expect(trace.time_range?.earliest).toEqual({
      timestamp: "10001000",
      derived_utc: "2026-12-22T10:20:31.400Z",
    });
    expect(trace.event_types).toEqual([
      {
        metadata_id: 1,
        provider_name: RUNTIME_PROVIDER,
        event_id: 80,
        event_name: null,
        version: 1,
        level: 4,
        keywords: "0x8000",
        opcode: 1,
        events: 1,
      },
      expect.objectContaining({ event_name: "ThreadSample", opcode: null }),
    ]);
    expect(trace.providers.map(({ sampled }) => sampled)).toEqual([
      false,
      true,
    ]);
    expect(trace.events[0]).toEqual({
      ordinal: 0,
      metadata_id: 1,
      timestamp: "10001000",
      thread_id: "18446744073709551615",
      capture_thread_id: "7",
      sequence_number: 1,
      stack_id: 1,
      payload_offset: bytes.indexOf("payload"),
      payload_bytes: 7,
      activity_id: "00112233-4455-6677-8899-aabbccddeeff",
    });
    expect(trace.events[1]).not.toHaveProperty("activity_id");
    expect(trace.summary).toMatchObject({
      events: 2,
      event_blocks: 1,
      metadata_blocks: 1,
      stack_blocks: 1,
      sequence_point_blocks: 1,
    });
    expect(trace.diagnostics).toEqual([]);
    expect(trace.source_coverage).toMatchObject({
      status: "complete-within-scope",
      examined_bytes: bytes.length,
    });
  });

  it("reads uncompressed event headers", () => {
    const trace = parse(
      traceStream([
        runtimeType,
        eventBlock(
          [
            { sequence: 1, payload: Buffer.from("abc") },
            { sequence: 2, timestamp: 2_000n },
          ],
          false,
        ),
      ]),
    );
    expect(trace.diagnostics).toEqual([]);
    expect(
      trace.events.map(({ timestamp, payload_bytes }) => [
        timestamp,
        payload_bytes,
      ]),
    ).toEqual([
      ["1000", 3],
      ["2000", 0],
    ]);
  });

  it("reuses omitted compressed fields from the previous event", () => {
    const header = Buffer.alloc(20);
    header.writeUInt16LE(20, 0);
    header.writeUInt16LE(1, 2);
    const first = Buffer.of(0b10000111, 1, 0, 9, 0, 8, 100, 2, 0xaa, 0xbb);
    const second = Buffer.of(0, 5, 0xcc, 0xdd);
    const trace = parse(
      traceStream([
        runtimeType,
        block("EventBlock", Buffer.concat([header, first, second])),
      ]),
    );
    expect(trace.diagnostics).toEqual([]);
    expect(trace.events[1]).toMatchObject({
      metadata_id: 1,
      capture_thread_id: "9",
      thread_id: "8",
      sequence_number: 2,
      timestamp: "105",
      payload_bytes: 2,
    });
  });

  it("refuses a version 6 trace by name without decoding events", () => {
    const trace = parse(
      Buffer.concat([
        Buffer.from("Nettrace"),
        u32(0),
        u32(6),
        u32(1),
        Buffer.alloc(16),
      ]),
    );
    expect(trace.format_version).toEqual({ major: 6, minor: 1 });
    expect(trace.recording).toBeNull();
    expect(trace.diagnostics).toMatchObject([
      {
        code: "unsupported-version",
        message: expect.stringContaining("version 6"),
      },
    ]);
    expect(trace.source_coverage.status).toBe("not-decoded");
  });

  it("reports a file that is not a trace", () => {
    expect(codes(Buffer.from("Nettrace is a format"))).toEqual([
      "not-a-nettrace-file",
    ]);
  });

  it("reports truncation at every cut and keeps the events before it", () => {
    const bytes = netTrace(3);
    const whole = parse(bytes);
    expect(whole.source_coverage.status).toBe("complete-within-scope");
    let previous = 0;
    for (let length = 12; length < bytes.length; length += 1) {
      const cut = parse(bytes.subarray(0, length));
      expect(cut.source_coverage.status, String(length)).not.toBe(
        "complete-within-scope",
      );
      expect(
        cut.diagnostics.map(({ code }) => code),
        String(length),
      ).toEqual(["truncated-stream"]);
      expect(cut.events).toEqual(whole.events.slice(0, cut.events.length));
      expect(cut.events.length).toBeGreaterThanOrEqual(previous);
      previous = cut.events.length;
    }
    expect(previous).toBe(3);
  });

  describe("event loss", () => {
    it("counts gaps between events and at a sequence point", () => {
      const trace = parse(
        traceStream([
          runtimeType,
          eventsAt(1, 2, 6),
          sequencePoint([[7n, 10]]),
          eventsAt(11),
        ]),
      );
      expect(trace.loss).toEqual({
        lost_events: 7,
        threads_with_loss: 1,
        threads: [{ capture_thread_id: "7", lost_events: 7 }],
      });
      expect(trace.source_coverage.status).toBe("partial");
    });

    it("treats a sequence point behind the last event as a lower bound", () => {
      const trace = parse(
        traceStream([
          runtimeType,
          eventsAt(1, 2, 3),
          sequencePoint([[7n, 2]]),
          eventsAt(4),
        ]),
      );
      expect(trace.loss.lost_events).toBe(0);
      expect(trace.source_coverage.status).toBe("complete-within-scope");
    });

    it("continues across 32-bit wraparound", () => {
      const trace = parse(
        traceStream([runtimeType, eventsAt(0xfffffffe, 0xffffffff, 0, 1)]),
      );
      expect(trace.loss.lost_events).toBe(0);
      expect(
        trace.events.map(({ sequence_number }) => sequence_number),
      ).toEqual([0xfffffffe, 0xffffffff, 0, 1]);
      expect(trace.diagnostics.map(({ code }) => code)).toEqual([
        "sequence-start-gap",
      ]);
    });

    it("does not count loss when a thread ID restarts numbering", () => {
      const trace = parse(
        traceStream([
          runtimeType,
          eventsAt(1, 2, 3, 1, 2),
          sequencePoint([[7n, 3]]),
        ]),
      );
      expect(trace.loss.lost_events).toBe(0);
      expect(trace.diagnostics.map(({ code }) => code)).toEqual([
        "sequence-reset",
      ]);
    });

    it("flags a thread whose first number is late without counting it", () => {
      const trace = parse(
        traceStream([
          runtimeType,
          eventsAt(5),
          sequencePoint([
            [7n, 5],
            [8n, 4],
            [9n, 0],
          ]),
        ]),
      );
      expect(trace.loss.lost_events).toBe(0);
      expect(trace.diagnostics.map(({ code }) => code)).toEqual([
        "sequence-start-gap",
        "sequence-start-gap",
      ]);
    });

    it("does not call events in a skipped block lost, but counts later gaps", () => {
      const trace = parse(
        traceStream([
          runtimeType,
          eventsAt(1),
          block("EventBlock", Buffer.alloc(24)),
          eventsAt(9, 12),
        ]),
      );
      expect(trace.summary.events).toBe(3);
      expect(trace.loss.lost_events).toBe(2);
      expect(trace.diagnostics.map(({ code }) => code)).toEqual([
        "malformed-block",
      ]);
    });
  });

  it("keeps events whose type the file never described", () => {
    const trace = parse(
      traceStream([
        runtimeType,
        eventBlock([
          { sequence: 1 },
          { metadataId: 9, sequence: 2 },
          { metadataId: 9, sequence: 3 },
        ]),
      ]),
    );
    expect(trace.summary).toMatchObject({
      events: 3,
      unknown_metadata_events: 2,
    });
    expect(trace.diagnostics.map(({ code }) => code)).toEqual([
      "unknown-metadata",
    ]);
  });

  it("reads an opcode behind nested field definitions", () => {
    const nested = Buffer.concat([
      u32(2),
      u32(1),
      u32(1),
      u32(9),
      utf16("Inner"),
      utf16("Outer"),
      u32(18),
      utf16("Text"),
    ]);
    const type = { id: 1, provider: "P", eventId: 3, opcode: 11 };
    expect(
      parse(traceStream([metadataBlock([{ ...type, fields: nested }])]))
        .event_types[0]?.opcode,
    ).toBe(11);
    const damaged = parse(
      traceStream([metadataBlock([{ ...type, fields: u32(0xffffffff) }])]),
    );
    expect(damaged.event_types[0]).toMatchObject({ event_id: 3, opcode: null });
    expect(damaged.diagnostics.map(({ code }) => code)).toEqual([
      "unreadable-metadata-fields",
    ]);
  });

  it("skips a block needing a newer reader and stops at an unknown object", () => {
    expect(
      codes(
        traceStream([
          runtimeType,
          block("StackBlock", Buffer.alloc(8), 3),
          eventsAt(1),
        ]),
      ),
    ).toEqual(["unsupported-block"]);
    expect(codes(traceStream([block("Mystery", u64(0n))]))).toEqual([
      "malformed-stream",
    ]);
  });

  it("reports bytes after the end of the trace", () => {
    expect(codes(traceStream([], { end: Buffer.of(1, 2, 3) }))).toEqual([
      "trailing-bytes",
    ]);
  });

  it("pages events while counting all of them", () => {
    const page = parse(netTrace(5), 3, 1);
    expect(page.events.map(({ ordinal }) => ordinal)).toEqual([3]);
    expect(page.page).toEqual({
      offset: 3,
      limit: 1,
      returned: 1,
      total: 5,
      next_offset: 4,
    });
    expect(page.providers[0]?.events).toBe(5);
    expect(page.source_coverage.status).toBe("complete-within-scope");
    expect(parse(netTrace(5), 9, 1).page).toMatchObject({
      returned: 0,
      next_offset: null,
    });
  });

  it("stops tracking capture threads at its limit and says so", () => {
    const threads = Array.from(
      { length: NETTRACE_MAX_TRACKED + 1 },
      (_, index) => [BigInt(index), 0] as const,
    );
    const within = parse(
      traceStream([sequencePoint(threads.slice(0, NETTRACE_MAX_TRACKED))]),
    );
    expect(within.source_coverage.status).toBe("complete-within-scope");
    const beyond = parse(
      traceStream([sequencePoint(threads), sequencePoint(threads)]),
    );
    expect(beyond.diagnostics.map(({ code }) => code)).toEqual([
      "tracking-limit-reached",
    ]);
    expect(beyond.source_coverage.status).toBe("partial");
  });

  it("stops tracking event types at its limit and still counts their events", () => {
    const type = { provider: "P", eventId: 1 };
    const trace = parse(
      traceStream([
        metadataBlock(
          Array.from({ length: NETTRACE_MAX_TRACKED + 1 }, (_, index) => ({
            ...type,
            id: index + 1,
          })),
        ),
        metadataBlock([{ ...type, id: 1, name: "Redefined" }]),
        eventBlock([
          { metadataId: 1, sequence: 1 },
          { metadataId: NETTRACE_MAX_TRACKED + 1, sequence: 2 },
        ]),
      ]),
    );
    expect(trace.summary).toMatchObject({
      events: 2,
      event_types: NETTRACE_MAX_TRACKED,
      unknown_metadata_events: 1,
    });
    expect(trace.event_types[0]).toMatchObject({
      event_name: "Redefined",
      events: 1,
    });
    expect(trace.diagnostics.map(({ code }) => code)).toEqual([
      "unknown-metadata",
      "listing-limit-reached",
      "tracking-limit-reached",
    ]);
  });

  it("bounds the characters kept for names, including redefinitions", () => {
    const name = "n".repeat(NETTRACE_MAX_NAME_CHARACTERS / 2);
    const type = { provider: "", eventId: 1, name };
    const trace = parse(
      traceStream([
        metadataBlock([
          { ...type, id: 1 },
          { ...type, id: 2 },
          { ...type, id: 1, name: "x" },
          { ...type, id: 3, name: "" },
        ]),
      ]),
    );
    expect(
      trace.event_types.map(({ metadata_id, event_name }) => [
        metadata_id,
        event_name?.length ?? 0,
      ]),
    ).toEqual([
      [1, name.length],
      [2, name.length],
      [3, 0],
    ]);
    expect(trace.diagnostics.map(({ code }) => code)).toEqual([
      "tracking-limit-reached",
    ]);
    expect(trace.source_coverage.status).toBe("partial");
  });

  it("reports the tracking limit even when other problems fill the list", () => {
    const trace = parse(
      traceStream([
        sequencePoint(
          Array.from(
            { length: NETTRACE_MAX_TRACKED + 1 },
            (_, index) => [BigInt(index), 5] as const,
          ),
        ),
      ]),
    );
    expect(trace.diagnostics.slice(-2).map(({ code }) => code)).toEqual([
      "tracking-limit-reached",
      "diagnostic-limit-reached",
    ]);
  });

  it("bounds diagnostics", () => {
    const trace = parse(
      traceStream([
        eventBlock(
          Array.from({ length: NETTRACE_MAX_DIAGNOSTICS + 5 }, (_, index) => ({
            metadataId: index + 1,
            sequence: index + 1,
          })),
        ),
      ]),
    );
    expect(
      trace.diagnostics.filter(({ code }) => code === "unknown-metadata"),
    ).toHaveLength(NETTRACE_MAX_DIAGNOSTICS);
    expect(trace.diagnostics.map(({ code }) => code)).toContain(
      "diagnostic-limit-reached",
    );
    expect(trace.summary.unknown_metadata_events).toBe(
      NETTRACE_MAX_DIAGNOSTICS + 5,
    );
  });
});

describe("NetTrace exception payloads", () => {
  it.each([
    [4, 4, "0xfedcba98"],
    [5, 8, "0xfedcba9876543210"],
  ] as const)(
    "uses the recorded pointer width in trace version %i",
    (version, pointerBytes, pointer) => {
      const payload = exceptionThrownPayload({ pointerBytes });
      const bytes = traceStream(
        [
          metadataBlock([exceptionThrownType]),
          eventBlock([{ sequence: 1, payload }]),
        ],
        { version, pointerBytes },
      );
      const opaque = parse(bytes);
      expect(opaque.events[0]).not.toHaveProperty("exception_payload");
      expect(opaque.source_coverage.payloads).toBe("not-decoded");
      const trace = parse(bytes, 0, 1, payload.length);
      expect(trace.events[0]?.exception_payload).toEqual({
        status: "decoded",
        exception_type: "System.InvalidOperationException",
        exception_message: "fixture café 🚦",
        instruction_pointer: pointer,
        hresult: "0x80131509",
        flags: 16,
        clr_instance_id: 2,
      });
      expect(trace.source_coverage.payloads).toMatchObject({
        scope: "runtime-exceptions-on-page",
        decoded: 1,
        unavailable: 0,
        max_exception_payload_bytes: payload.length,
      });
    },
  );

  it("keeps late metadata unknown and rejects conflicting event identities", () => {
    const payload = exceptionThrownPayload();
    const bytes = traceStream([
      eventBlock([{ metadataId: 4, sequence: 1, payload }]),
      metadataBlock([
        exceptionThrownType,
        { ...exceptionThrownType, id: 2, version: 2 },
        { ...exceptionThrownType, id: 3, provider: "Other" },
        { ...exceptionThrownType, id: 4 },
      ]),
      eventBlock([
        { sequence: 2, payload },
        { metadataId: 2, sequence: 3, payload },
        { metadataId: 3, sequence: 4, payload },
      ]),
      metadataBlock([{ ...exceptionThrownType, eventId: 81 }]),
      eventBlock([
        { sequence: 5, payload },
        { metadataId: 4, sequence: 6, payload },
      ]),
    ]);
    const trace = parse(bytes, 0, 6, payload.length);
    expect(
      trace.events.map(({ exception_payload }) => exception_payload?.status),
    ).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "decoded",
    ]);
    expect(
      trace.event_types.map(({ metadata_id, events }) => [metadata_id, events]),
    ).toEqual([
      [2, 1],
      [3, 1],
      [4, 1],
    ]);
    expect(trace.summary.unknown_metadata_events).toBe(3);
    expect(trace.diagnostics.map(({ code }) => code)).toContain(
      "conflicting-metadata",
    );
    expect(trace.source_coverage.status).toBe("partial");
  });

  it("keeps an ID unresolved after an incomplete replacement definition", () => {
    const payload = exceptionThrownPayload();
    const incomplete = Buffer.concat([u32(1), utf16("Other"), u32(81)]);
    const bytes = traceStream([
      metadataBlock([exceptionThrownType, { ...exceptionThrownType, id: 2 }]),
      eventBlock([{ sequence: 1, payload }]),
      metadataBlock([incomplete]),
      eventBlock([{ sequence: 2, payload }]),
      metadataBlock([incomplete]),
      metadataBlock([exceptionThrownType]),
      eventBlock([
        { sequence: 3, payload },
        { metadataId: 2, sequence: 4, payload },
      ]),
    ]);
    const trace = parse(bytes, 0, 4, payload.length);
    expect(trace.events.map(({ metadata_id }) => metadata_id)).toEqual([
      1, 1, 1, 2,
    ]);
    expect(
      trace.events.map(({ exception_payload }) => exception_payload?.status),
    ).toEqual([undefined, undefined, undefined, "decoded"]);
    expect(trace.event_types.map(({ metadata_id }) => metadata_id)).toEqual([
      2,
    ]);
    expect(trace.summary.unknown_metadata_events).toBe(3);
    expect(trace.source_coverage).toMatchObject({
      status: "partial",
      payloads: { decoded: 1, unavailable: 0 },
    });
    expect(trace.diagnostics.map(({ code }) => code)).toEqual([
      "malformed-block",
      "malformed-block",
    ]);
  });

  it("reports payload failures without losing event headers or subsequent events", () => {
    const payload = exceptionThrownPayload();
    const bytes = traceStream([
      metadataBlock([exceptionThrownType]),
      eventBlock([
        { sequence: 1, payload: payload.subarray(0, -1) },
        { sequence: 2, payload: Buffer.concat([payload, Buffer.of(42)]) },
        { sequence: 3, payload },
      ]),
    ]);
    const trace = parse(bytes, 0, 3, payload.length * 3);
    expect(
      trace.events.map(({ exception_payload }) => exception_payload?.status),
    ).toEqual(["truncated", "malformed", "decoded"]);
    expect(trace.source_coverage).toMatchObject({
      status: "complete-within-scope",
      payloads: { decoded: 1, unavailable: 2 },
    });
    const unknownWidth = parse(
      traceStream(
        [
          metadataBlock([exceptionThrownType]),
          eventBlock([{ sequence: 1, payload }]),
        ],
        { pointerBytes: 6 },
      ),
      0,
      1,
      payload.length,
    );
    expect(unknownWidth.events[0]?.exception_payload).toEqual({
      status: "unsupported-pointer-width",
    });
  });

  it("charges only payloads on the selected page and reports budget exhaustion", () => {
    const payload = exceptionThrownPayload();
    const bytes = traceStream([
      metadataBlock([exceptionThrownType]),
      eventBlock([1, 2, 3].map((sequence) => ({ sequence, payload }))),
    ]);
    const trace = parse(bytes, 1, 2, payload.length);
    expect(trace.events.map(({ ordinal }) => ordinal)).toEqual([1, 2]);
    expect(trace.events[0]?.exception_payload?.status).toBe("decoded");
    expect(trace.events[1]?.exception_payload).toEqual({
      status: "byte-budget-exceeded",
      remaining_bytes: 0,
    });
    expect(trace.source_coverage.payloads).toMatchObject({
      decoded: 1,
      unavailable: 1,
    });
    const retry = parse(bytes, 2, 1, payload.length);
    expect(retry.events[0]?.exception_payload?.status).toBe("decoded");
  });

  it("reports non-zero plain event alignment padding instead of complete coverage", () => {
    const clean = traceStream([
      runtimeType,
      eventBlock(
        [
          { sequence: 1, payload: Buffer.of(0x41) },
          { sequence: 2, payload: Buffer.of(0x42, 0x43) },
        ],
        false,
      ),
    ]);
    expect(parse(clean).source_coverage.status).toBe("complete-within-scope");

    const dirtyEventPadding = Buffer.from(clean);
    const payloadAt = dirtyEventPadding.lastIndexOf(0x41);
    dirtyEventPadding[payloadAt + 1] = 0xfe;
    const dirty = parse(dirtyEventPadding);
    expect(dirty.source_coverage.status).toBe("partial");
    expect(dirty.diagnostics).toEqual([
      {
        offset: payloadAt + 1,
        code: "malformed-block",
        message: expect.stringContaining(
          "alignment padding contains non-zero byte",
        ),
      },
    ]);
  });

  it("reports non-zero block header alignment padding as malformed-stream", () => {
    const bytes = traceStream([block("MetadataBlock", Buffer.of(1), 2)]);
    const marker = bytes.indexOf(Buffer.from("MetadataBlock"), 0);
    const sizeFieldOffset = marker + "MetadataBlock".length + 1;
    const afterSize = sizeFieldOffset + 4;
    const padBytes = (4 - (afterSize % 4)) % 4;
    if (padBytes === 0)
      throw new Error("Expected non-zero block header padding");
    bytes[afterSize] = 0x7f;
    const result = parse(bytes);
    expect(result.source_coverage.status).toBe("partial");
    expect(result.diagnostics).toEqual([
      {
        offset: afterSize,
        code: "malformed-stream",
        message: expect.stringContaining(
          "alignment padding contains non-zero byte",
        ),
      },
    ]);
  });

  it("reports non-zero internal plain event padding instead of complete coverage", () => {
    const body = Buffer.concat([
      u32(1 | 0x80000000),
      u32(1),
      u64(7n),
      u64(7n),
      u32(0),
      u32(0),
      u64(1_000n),
      Buffer.alloc(16),
      Buffer.alloc(16),
      u32(1),
      Buffer.of(0x41),
    ]);
    const internalPadding = 2;
    const rawEvent = Buffer.concat([
      u32(body.length + internalPadding),
      body,
      Buffer.alloc(internalPadding),
    ]);
    const blobHeader = Buffer.alloc(20);
    blobHeader.writeUInt16LE(20, 0);
    blobHeader.writeUInt16LE(0, 2);
    const alignPad = Buffer.alloc((4 - (rawEvent.length % 4)) % 4);
    const clean = traceStream([
      runtimeType,
      block("EventBlock", Buffer.concat([blobHeader, rawEvent, alignPad])),
    ]);
    expect(parse(clean).source_coverage.status).toBe("complete-within-scope");

    const dirty = Buffer.from(clean);
    const paddingAt = dirty.lastIndexOf(0x41) + 1;
    dirty[paddingAt] = 0xab;
    const result = parse(dirty);
    expect(result.source_coverage.status).toBe("partial");
    expect(result.diagnostics).toEqual([
      {
        offset: paddingAt,
        code: "malformed-block",
        message: `event padding contains non-zero byte at offset ${paddingAt}. The rest of this EventBlock was skipped.`,
      },
    ]);
  });
});
