import { sha256Hex } from "../../kernel/sha256Hex.js";
import { BinaryFormatFailure } from "../binaryContainer.js";
import { Budget } from "../budget.js";
import { BINARY_GUID_BYTES, formatBinaryGuid } from "../binaryGuid.js";
import {
  NETTRACE_MAX_DIAGNOSTICS,
  NETTRACE_MAX_EVENT_TYPES,
  NETTRACE_MAX_LOSS_THREADS,
  NETTRACE_MAX_NAME_CHARACTERS,
  NETTRACE_MAX_PROVIDERS,
  NETTRACE_MAX_TRACKED,
  type NetTrace,
  type NetTraceArtifact,
} from "./netTrace.js";
import { readNetTraceException } from "./netTraceException.js";
import { hasNetTraceHeader } from "./netTraceFormat.js";
import {
  malformedTrace,
  NetTraceCursor,
  netTraceDecodeCheckpoint,
  readEventBlobs,
  readEventType,
  readOpcode,
  type NetTraceEventHeader,
  type NetTraceEventType,
} from "./netTraceStream.js";

const SERIALIZATION_NAME = "!FastSerialization.1";
const STREAM_HEADER_BYTES = 32;
const VERSIONED_HEADER_BYTES = 20;
const NULL_REFERENCE_TAG = 1;
const BEGIN_OBJECT_TAG = 5;
const END_OBJECT_TAG = 6;
const MIN_TRACE_VERSION = 4;
const MAX_TRACE_VERSION = 5;
const BLOCK_READER_VERSION = 2;
const MAX_TYPE_NAME_BYTES = 256;
const SEQUENCE_HALF_RANGE = 0x8000_0000;
const TRACKING_LIMITS = {
  types: `The file describes more event types than REA tracks (${NETTRACE_MAX_TRACKED} types or ${NETTRACE_MAX_NAME_CHARACTERS} characters of names). The rest are left out of event_types, providers and their totals.`,
  threads: `The file names more than ${NETTRACE_MAX_TRACKED} capture threads. Lost events on the rest are not counted.`,
} as const;
const SAMPLE_PROFILER = "Microsoft-DotNETCore-SampleProfiler";
const EMPTY_GUID = Buffer.alloc(BINARY_GUID_BYTES);

const BLOCK_COUNTERS = {
  EventBlock: "event_blocks",
  MetadataBlock: "metadata_blocks",
  StackBlock: "stack_blocks",
  SPBlock: "sequence_point_blocks",
} as const;
type BlockName = keyof typeof BLOCK_COUNTERS;

const isBlockName = (name: string): name is BlockName =>
  Object.hasOwn(BLOCK_COUNTERS, name);

const OPAQUE_PAYLOADS =
  "Event payloads are not decoded and stacks are not resolved to methods; payload_offset and payload_bytes locate each payload in the file.";
const PARTIAL_PAYLOADS =
  "Payload decoding covers only listed ExceptionThrown version 1 events identified by their runtime provider metadata. Stacks are not resolved to methods; payload_offset and payload_bytes locate each payload in the file.";
const limitations = (payloads: string): string[] => [
  "An event missing from this file is not evidence that it did not occur: the providers, keywords and levels enabled while recording are not stated in the file.",
  payloads,
  "recorded_process_id is historical. It does not identify a process running now.",
  "Events are listed in file order, which is not guaranteed to be time order. UTC times are derived from the recorded clock synchronization point.",
];

interface NetTracePage {
  readonly offset: number;
  readonly maxEvents: number;
  readonly exceptionPayloadBytes?: number | undefined;
}

type Diagnostic = NetTrace["diagnostics"][number];
type Recording = NonNullable<NetTrace["recording"]>;

interface EventTypeState extends Omit<
  NetTraceEventType,
  "providerName" | "eventName"
> {
  readonly providerName: string;
  readonly providerNameAt: number;
  readonly eventName: string;
  readonly opcode: number | null;
  identity: "current" | "unreadable" | "unresolved";
  events: number;
}

interface ThreadState {
  last: number;
  lost: number;
  reset: boolean;
  skippedEventBlocks: number;
}

const recordingTime = (cursor: NetTraceCursor): string | null => {
  const [year, month, , day, hour, minute, second, millisecond] = Array.from(
    { length: 8 },
    () => cursor.u16(),
  ) as [number, number, number, number, number, number, number, number];
  const text = `${String(year).padStart(4, "0")}-${[month, day]
    .map((part) => String(part).padStart(2, "0"))
    .join("-")}T${[hour, minute, second]
    .map((part) => String(part).padStart(2, "0"))
    .join(":")}.${String(millisecond).padStart(3, "0")}Z`;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString() !== text
    ? null
    : text;
};

const readRecording = (cursor: NetTraceCursor): Recording => ({
  sync_time_utc: recordingTime(cursor),
  sync_timestamp: cursor.i64().toString(),
  timestamp_frequency_hz: cursor.i64().toString(),
  pointer_bytes: cursor.i32(),
  recorded_process_id: cursor.i32(),
  processors: cursor.i32(),
  expected_cpu_sampling_rate: cursor.i32(),
});

const eventTime = (timestamp: bigint, recording: Recording) => {
  const frequency = BigInt(recording.timestamp_frequency_hz);
  let derived: string | null = null;
  if (recording.sync_time_utc !== null && frequency > 0n) {
    const elapsed =
      ((timestamp - BigInt(recording.sync_timestamp)) * 1000n) / frequency;
    const date = new Date(
      Date.parse(recording.sync_time_utc) + Number(elapsed),
    );
    if (!Number.isNaN(date.getTime())) derived = date.toISOString();
  }
  return { timestamp: timestamp.toString(), derived_utc: derived };
};

class NetTraceDecoder {
  readonly #checkpoint = netTraceDecodeCheckpoint();
  readonly #types = new Map<number, EventTypeState>();
  readonly #unknown = new Set<number>();
  readonly #threads = new Map<bigint, ThreadState>();
  readonly #events: NetTrace["events"] = [];
  readonly #exceptionEvents: NetTrace["events"] = [];
  readonly #diagnostics: Diagnostic[] = [];
  readonly #blocks = {
    event_blocks: 0,
    metadata_blocks: 0,
    stack_blocks: 0,
    sequence_point_blocks: 0,
  };
  readonly #untracked = new Set<keyof typeof TRACKING_LIMITS>();
  readonly #nameCharacters = new Budget(NETTRACE_MAX_NAME_CHARACTERS);
  readonly #exceptionBytes: Budget | undefined;
  #decodedExceptions = 0;
  #unavailableExceptions = 0;
  #unknownEvents = 0;
  #diagnosticsSuppressed = false;
  #skippedEventBlocks = 0;
  #total = 0;
  #earliest: bigint | null = null;
  #latest: bigint | null = null;
  #version: NetTrace["format_version"] = null;
  #recording: Recording | null = null;
  #examined = 0;

  constructor(
    readonly bytes: Buffer,
    readonly artifact: NetTraceArtifact,
    readonly page: NetTracePage,
  ) {
    if (page.exceptionPayloadBytes !== undefined)
      this.#exceptionBytes = new Budget(page.exceptionPayloadBytes);
  }

  #diagnose(
    code: Diagnostic["code"],
    offset: number | null,
    message: string,
  ): void {
    if (this.#diagnostics.length >= NETTRACE_MAX_DIAGNOSTICS)
      this.#diagnosticsSuppressed = true;
    else this.#diagnostics.push({ offset, code, message });
  }

  #unknownType(metadataId: number, offset: number): void {
    if (this.#unknown.has(metadataId)) return;
    if (this.#unknown.size >= NETTRACE_MAX_DIAGNOSTICS) {
      this.#diagnosticsSuppressed = true;
      return;
    }
    this.#unknown.add(metadataId);
    this.#diagnose(
      "unknown-metadata",
      offset,
      this.#untracked.has("types")
        ? `Events use type ${metadataId}, which the file had not described or which is past the event type limit; their provider and name are unknown.`
        : `Events use type ${metadataId}, which the file had not described; their provider and name are unknown.`,
    );
  }

  *decode(): Generator<void, NetTrace> {
    const { bytes } = this;
    if (!hasNetTraceHeader(bytes))
      this.#diagnose(
        "not-a-nettrace-file",
        0,
        "The file does not start with a complete NetTrace header.",
      );
    else {
      const cursor = new NetTraceCursor(
        bytes,
        8,
        bytes.length,
        this.#checkpoint,
      );
      try {
        yield* this.#readStream(cursor);
      } catch (failure: unknown) {
        this.#streamFailure(failure, cursor.at);
      }
      this.#examined = Math.max(this.#examined, cursor.at);
    }
    return yield* this.#report();
  }

  #streamFailure(failure: unknown, offset: number): void {
    if (!(failure instanceof BinaryFormatFailure)) throw failure;
    this.#diagnose(
      failure.failure.kind === "truncated"
        ? "truncated-stream"
        : "malformed-stream",
      offset,
      `${failure.message}. Decoding stopped here; later events, if any, were not read.`,
    );
  }

  *#readStream(cursor: NetTraceCursor): Generator<void> {
    if (cursor.u32() === 0) {
      cursor.at = 0;
      cursor.skip(VERSIONED_HEADER_BYTES, "stream header");
      this.#unsupported(cursor.reading.u32(12), cursor.reading.u32(16));
      return;
    }
    const nameAt = cursor.skip(SERIALIZATION_NAME.length, "stream header");
    if (
      this.bytes.toString("latin1", nameAt, STREAM_HEADER_BYTES) !==
      SERIALIZATION_NAME
    )
      throw malformedTrace(
        "The serialization header is not recognized",
        nameAt,
      );
    if (!this.#readTraceObject(cursor)) return;
    for (;;) {
      const objectAt = cursor.at;
      const tag = cursor.u8();
      if (tag === NULL_REFERENCE_TAG) {
        if (cursor.at < this.bytes.length)
          this.#diagnose(
            "trailing-bytes",
            cursor.at,
            `${this.bytes.length - cursor.at} bytes follow the end of the trace and were not read.`,
          );
        return;
      }
      if (!(yield* this.#readBlock(cursor, objectAt, tag))) return;
      if (cursor.checkpoint()) yield;
    }
  }

  #unsupported(major: number, minor: number | null): void {
    this.#version = { major, minor };
    this.#diagnose(
      "unsupported-version",
      0,
      `This trace uses NetTrace version ${major}. REA reads versions 4 and 5, so no events were decoded. The trace may still be valid: open it with PerfView or another reader for this version, or ask whether it can be recorded again with "dotnet-trace collect", which records versions REA reads.`,
    );
  }

  #readObjectType(cursor: NetTraceCursor, tag: number, objectAt: number) {
    if (
      tag !== BEGIN_OBJECT_TAG ||
      cursor.u8() !== BEGIN_OBJECT_TAG ||
      cursor.u8() !== NULL_REFERENCE_TAG
    )
      throw malformedTrace("Expected the start of a trace object", objectAt);
    const version = cursor.u32();
    const readerVersion = cursor.u32();
    const nameBytes = cursor.u32();
    if (nameBytes > MAX_TYPE_NAME_BYTES)
      throw malformedTrace("Trace object type name is too long", objectAt);
    const nameAt = cursor.skip(nameBytes, "object type name");
    const name = this.bytes.toString("utf8", nameAt, cursor.at);
    this.#requireEndObject(cursor);
    return { version, readerVersion, name };
  }

  #requireEndObject(cursor: NetTraceCursor): void {
    if (cursor.u8() !== END_OBJECT_TAG)
      throw malformedTrace("Expected the end of a trace object", cursor.at - 1);
  }

  #readTraceObject(cursor: NetTraceCursor): boolean {
    const objectAt = cursor.at;
    const type = this.#readObjectType(cursor, cursor.u8(), objectAt);
    if (type.name !== "Trace")
      throw malformedTrace(
        "The first object is not the trace header",
        objectAt,
      );
    if (
      type.version < MIN_TRACE_VERSION ||
      type.readerVersion > MAX_TRACE_VERSION
    ) {
      this.#unsupported(type.version, null);
      return false;
    }
    this.#version = { major: type.version, minor: null };
    this.#recording = readRecording(cursor);
    this.#requireEndObject(cursor);
    return true;
  }

  *#readBlock(
    cursor: NetTraceCursor,
    objectAt: number,
    tag: number,
  ): Generator<void, boolean> {
    const type = this.#readObjectType(cursor, tag, objectAt);
    if (!isBlockName(type.name))
      throw malformedTrace(
        `Trace object type ${JSON.stringify(type.name)} is not recognized and its extent is unknown`,
        objectAt,
      );
    const size = cursor.u32();
    cursor.align();
    const blockAt = cursor.at;
    const declaredEnd = blockAt + size;
    const end = Math.min(declaredEnd, this.bytes.length);
    this.#blocks[BLOCK_COUNTERS[type.name]] += 1;
    if (type.readerVersion > BLOCK_READER_VERSION) {
      if (type.name === "EventBlock") this.#skippedEventBlocks += 1;
      this.#diagnose(
        "unsupported-block",
        blockAt,
        `${type.name} needs reader version ${type.readerVersion}; its ${size} bytes were skipped.`,
      );
    } else {
      const block = new NetTraceCursor(
        this.bytes,
        blockAt,
        end,
        this.#checkpoint,
      );
      try {
        yield* this.#readBlockContent(type.name, block);
      } catch (failure: unknown) {
        if (!(failure instanceof BinaryFormatFailure)) throw failure;
        if (type.name === "EventBlock") this.#skippedEventBlocks += 1;
        if (declaredEnd <= this.bytes.length)
          this.#diagnose(
            "malformed-block",
            block.at,
            `${failure.message}. The rest of this ${type.name} was skipped.`,
          );
      }
    }
    cursor.at = end;
    if (declaredEnd > this.bytes.length) {
      this.#diagnose(
        "truncated-stream",
        this.bytes.length,
        `The file ends ${declaredEnd - this.bytes.length} bytes before the end of its last ${type.name}. Complete events before the cut are kept.`,
      );
      return false;
    }
    this.#requireEndObject(cursor);
    return true;
  }

  *#readBlockContent(name: BlockName, block: NetTraceCursor): Generator<void> {
    if (name === "EventBlock")
      yield* readEventBlobs(block, (header, payloadAt) =>
        this.#visitEvent(header, payloadAt),
      );
    else if (name === "MetadataBlock")
      yield* readEventBlobs(block, (header, payloadAt) =>
        this.#visitMetadata(payloadAt, header.payloadBytes),
      );
    else if (name === "SPBlock") yield* this.#readSequencePoint(block);
  }

  *#visitMetadata(payloadAt: number, payloadBytes: number): Generator<void> {
    const payload = new NetTraceCursor(
      this.bytes,
      payloadAt,
      payloadAt + payloadBytes,
      this.#checkpoint,
    );
    const metadataId = payload.u32();
    const previous = this.#types.get(metadataId);
    let type: NetTraceEventType;
    try {
      type = yield* readEventType(payload, metadataId);
    } catch (failure: unknown) {
      if (failure instanceof BinaryFormatFailure)
        this.#invalidateTypeIdentity(previous);
      throw failure;
    }
    if (previous?.identity === "unresolved") return;
    const { providerName, eventName } = type;
    const nameCharacters =
      (providerName.end -
        providerName.start +
        eventName.end -
        eventName.start) /
      2;
    if (
      previous !== undefined &&
      (previous.eventId !== type.eventId ||
        previous.version !== type.version ||
        !this.bytes
          .subarray(providerName.start, providerName.end)
          .equals(
            this.bytes.subarray(
              previous.providerNameAt,
              previous.providerNameAt + previous.providerName.length * 2,
            ),
          ))
    ) {
      this.#invalidateTypeIdentity(previous);
      this.#diagnose(
        "conflicting-metadata",
        payloadAt,
        `Metadata ID ${type.metadataId} describes different event identities. Its events are kept, but their type and payload interpretation are unknown.`,
      );
      return;
    }
    if (
      (this.#types.size >= NETTRACE_MAX_TRACKED && previous === undefined) ||
      !this.#nameCharacters.tryCharge(nameCharacters)
    ) {
      if (previous !== undefined) previous.identity = "unreadable";
      this.#untracked.add("types");
      return;
    }
    let opcode: number | null = null;
    try {
      opcode = yield* readOpcode(payload);
    } catch (failure: unknown) {
      if (!(failure instanceof BinaryFormatFailure)) throw failure;
      this.#diagnose(
        "unreadable-metadata-fields",
        payload.at,
        `The field list of event type ${type.metadataId} is malformed, so its opcode is unknown. Its identity was read.`,
      );
    }
    this.#types.set(type.metadataId, {
      ...type,
      providerName: this.bytes.toString(
        "utf16le",
        providerName.start,
        providerName.end,
      ),
      providerNameAt: providerName.start,
      eventName: this.bytes.toString("utf16le", eventName.start, eventName.end),
      opcode,
      identity: "current",
      events: previous?.events ?? 0,
    });
  }

  #invalidateTypeIdentity(type: EventTypeState | undefined): void {
    if (type === undefined || type.identity === "unresolved") return;
    type.identity = "unresolved";
    this.#unknownEvents += type.events;
  }

  #visitEvent(header: Readonly<NetTraceEventHeader>, payloadAt: number): void {
    const ordinal = this.#total;
    this.#total += 1;
    const type = this.#types.get(header.metadataId);
    if (type?.identity === "current") type.events += 1;
    else {
      this.#unknownEvents += 1;
      if (type?.identity !== "unresolved")
        this.#unknownType(header.metadataId, payloadAt);
    }
    this.#observeSequence(
      header.captureThreadId,
      header.sequenceNumber,
      payloadAt,
      true,
    );
    const { timestamp } = header;
    if (this.#earliest === null || timestamp < this.#earliest)
      this.#earliest = timestamp;
    if (this.#latest === null || timestamp > this.#latest)
      this.#latest = timestamp;
    if (
      ordinal < this.page.offset ||
      this.#events.length >= this.page.maxEvents
    )
      return;
    const activity = this.#activity(header.activityAt);
    const related = this.#activity(header.relatedActivityAt);
    const event: NetTrace["events"][number] = {
      ordinal,
      metadata_id: header.metadataId,
      timestamp: timestamp.toString(),
      thread_id: header.threadId.toString(),
      capture_thread_id: header.captureThreadId.toString(),
      sequence_number: header.sequenceNumber,
      stack_id: header.stackId,
      payload_offset: payloadAt,
      payload_bytes: header.payloadBytes,
      ...(activity === null ? {} : { activity_id: activity }),
      ...(related === null ? {} : { related_activity_id: related }),
    };
    this.#events.push(event);
    if (
      this.#exceptionBytes !== undefined &&
      type?.identity === "current" &&
      type.providerName === "Microsoft-Windows-DotNETRuntime" &&
      type.eventId === 80 &&
      type.version === 1
    )
      this.#exceptionEvents.push(event);
  }

  *#decodeExceptions(): Generator<void> {
    const budget = this.#exceptionBytes;
    if (budget === undefined || this.#recording === null) return;
    for (const event of this.#exceptionEvents) {
      if (this.#types.get(event.metadata_id)?.identity !== "unresolved")
        yield* this.#decodeExceptionPayload(
          event,
          budget,
          this.#recording.pointer_bytes,
        );
      if (this.#checkpoint()) yield;
    }
  }

  *#decodeExceptionPayload(
    event: NetTrace["events"][number],
    budget: Budget,
    pointerBytes: number,
  ): Generator<void> {
    const { payload_offset: at, payload_bytes: bytes } = event;
    if (!budget.tryCharge(bytes)) {
      this.#unavailableExceptions += 1;
      event.exception_payload = {
        status: "byte-budget-exceeded",
        remaining_bytes: budget.remaining,
      };
      return;
    }
    const payload = yield* readNetTraceException(
      new NetTraceCursor(this.bytes, at, at + bytes, this.#checkpoint),
      pointerBytes,
    );
    event.exception_payload = payload;
    if (payload.status === "decoded") this.#decodedExceptions += 1;
    else this.#unavailableExceptions += 1;
  }

  #activity(at: number | null): string | null {
    if (
      at === null ||
      this.bytes.subarray(at, at + BINARY_GUID_BYTES).equals(EMPTY_GUID)
    )
      return null;
    return formatBinaryGuid(
      new NetTraceCursor(
        this.bytes,
        at,
        at + BINARY_GUID_BYTES,
        this.#checkpoint,
      ).reading,
      at,
    );
  }

  *#readSequencePoint(block: NetTraceCursor): Generator<void> {
    block.i64();
    const threads = block.u32();
    for (let index = 0; index < threads; index += 1) {
      const at = block.at;
      this.#observeSequence(block.u64(), block.u32(), at, false);
      if (block.checkpoint()) yield;
    }
  }

  #observeSequence(
    threadId: bigint,
    sequence: number,
    offset: number,
    isEvent: boolean,
  ): void {
    const thread = this.#threads.get(threadId);
    const attempted = isEvent ? sequence - 1 : sequence;
    if (thread === undefined) {
      if (this.#threads.size >= NETTRACE_MAX_TRACKED) {
        this.#untracked.add("threads");
        return;
      }
      if (attempted > 0 && this.#skippedEventBlocks === 0)
        this.#diagnose(
          "sequence-start-gap",
          offset,
          `Capture thread ${threadId} first appears at sequence number ${sequence}. Numbering starts at 1, so earlier events on it may be missing; they are not counted in lost_events.`,
        );
      this.#threads.set(threadId, {
        last: sequence,
        lost: 0,
        reset: false,
        skippedEventBlocks: this.#skippedEventBlocks,
      });
      return;
    }
    const advanced = (sequence - thread.last) >>> 0;
    if (thread.skippedEventBlocks !== this.#skippedEventBlocks) {
      if (!isEvent && advanced >= SEQUENCE_HALF_RANGE) return;
      thread.last = sequence;
      thread.skippedEventBlocks = this.#skippedEventBlocks;
      return;
    }
    if (!isEvent) {
      if (thread.reset || advanced >= SEQUENCE_HALF_RANGE) return;
      thread.lost += advanced;
      thread.last = sequence;
      return;
    }
    if (
      advanced !== 1 &&
      (sequence === 1 || advanced === 0 || advanced >= SEQUENCE_HALF_RANGE)
    ) {
      if (!thread.reset)
        this.#diagnose(
          "sequence-reset",
          offset,
          `Sequence numbers on capture thread ${threadId} went from ${thread.last} to ${sequence}. The operating system may have reused the thread ID, so loss at this point is unknown.`,
        );
      thread.reset = true;
    } else thread.lost += advanced - 1;
    thread.last = sequence;
  }

  *#providers(): Generator<void, NetTrace["providers"]> {
    const providers = new Map<string, NetTrace["providers"][number]>();
    for (const type of this.#types.values()) {
      if (this.#checkpoint()) yield;
      if (type.identity === "unresolved") continue;
      const provider = providers.get(type.providerName) ?? {
        name: type.providerName,
        event_types: 0,
        events: 0,
        sampled: type.providerName === SAMPLE_PROFILER,
      };
      provider.event_types += 1;
      provider.events += type.events;
      providers.set(type.providerName, provider);
    }
    return [...providers.values()].sort(
      (left, right) => right.events - left.events,
    );
  }

  #limited<Item>(items: readonly Item[], limit: number, label: string): Item[] {
    if (items.length > limit)
      this.#diagnose(
        "listing-limit-reached",
        null,
        `Listed ${limit} of ${items.length} ${label}; the totals cover all of them.`,
      );
    return items.slice(0, limit);
  }

  *#loss(): Generator<void, NetTrace["loss"]> {
    const threads: NetTrace["loss"]["threads"] = [];
    let lostEvents = 0;
    for (const [id, thread] of this.#threads) {
      if (thread.lost > 0) {
        lostEvents += thread.lost;
        threads.push({
          capture_thread_id: id.toString(),
          lost_events: thread.lost,
        });
      }
      if (this.#checkpoint()) yield;
    }
    return {
      lost_events: lostEvents,
      threads_with_loss: threads.length,
      threads: this.#limited(
        threads,
        NETTRACE_MAX_LOSS_THREADS,
        "threads with lost events",
      ),
    };
  }

  #timeRange(): NetTrace["time_range"] {
    return this.#recording === null ||
      this.#earliest === null ||
      this.#latest === null
      ? null
      : {
          earliest: eventTime(this.#earliest, this.#recording),
          latest: eventTime(this.#latest, this.#recording),
        };
  }

  *#report(): Generator<void, NetTrace> {
    yield* this.#decodeExceptions();
    const providers = yield* this.#providers();
    const types = [...this.#types.values()].filter(
      ({ identity }) => identity !== "unresolved",
    );
    const listedProviders = this.#limited(
      providers,
      NETTRACE_MAX_PROVIDERS,
      "providers",
    );
    const listedTypes = this.#limited(
      types,
      NETTRACE_MAX_EVENT_TYPES,
      "event types",
    );
    const loss = yield* this.#loss();
    for (const limit of this.#untracked)
      this.#diagnostics.push({
        offset: null,
        code: "tracking-limit-reached",
        message: TRACKING_LIMITS[limit],
      });
    if (this.#diagnosticsSuppressed)
      this.#diagnostics.push({
        offset: null,
        code: "diagnostic-limit-reached",
        message: `More than ${NETTRACE_MAX_DIAGNOSTICS} problems were found; the rest are not listed.`,
      });
    const complete = this.#diagnostics.length === 0 && loss.lost_events === 0;
    const { offset, maxEvents } = this.page;
    const returned = this.#events.length;
    const next = offset + returned;
    const nextOffset = next < this.#total ? next : null;
    if (nextOffset !== null)
      this.#diagnostics.push({
        offset: null,
        code: "event-limit-reached",
        message: `Listed ${returned} of ${this.#total} events at max_events=${maxEvents}; repeat with offset=${nextOffset} for the next events.`,
      });
    const payloadBudget =
      this.#recording === null ? undefined : this.#exceptionBytes;
    return {
      trace_id: `nettrace_${sha256Hex(`nettrace\u0000${this.artifact.sha256}`)}`,
      format: "nettrace",
      artifact: this.artifact,
      format_version: this.#version,
      recording: this.#recording,
      time_range: this.#timeRange(),
      providers: listedProviders,
      event_types: listedTypes.map((type) => ({
        metadata_id: type.metadataId,
        provider_name: type.providerName,
        event_id: type.eventId,
        event_name: type.eventName === "" ? null : type.eventName,
        version: type.version,
        level: type.level,
        keywords: `0x${type.keywords.toString(16)}`,
        opcode: type.opcode,
        events: type.events,
      })),
      events: this.#events,
      page: {
        offset,
        limit: maxEvents,
        returned,
        total: this.#total,
        next_offset: nextOffset,
      },
      loss,
      diagnostics: this.#diagnostics,
      summary: {
        events: this.#total,
        event_types: types.length,
        providers: providers.length,
        unknown_metadata_events: this.#unknownEvents,
        ...this.#blocks,
        diagnostics: this.#diagnostics.length,
      },
      source_coverage: {
        scope: "event-headers",
        status:
          this.#recording === null
            ? "not-decoded"
            : complete
              ? "complete-within-scope"
              : "partial",
        examined_bytes: this.#examined,
        payloads:
          payloadBudget === undefined
            ? "not-decoded"
            : {
                scope: "runtime-exceptions-on-page",
                decoded: this.#decodedExceptions,
                unavailable: this.#unavailableExceptions,
                max_exception_payload_bytes: payloadBudget.maximum,
              },
        stacks: "not-resolved",
        live_process: "not-contacted",
      },
      limitations: limitations(
        payloadBudget === undefined ? OPAQUE_PAYLOADS : PARTIAL_PAYLOADS,
      ),
    };
  }
}

export const parseNetTraceSteps = (
  bytes: Buffer,
  artifact: NetTraceArtifact,
  page: NetTracePage,
): Generator<void, NetTrace> =>
  new NetTraceDecoder(bytes, artifact, page).decode();
