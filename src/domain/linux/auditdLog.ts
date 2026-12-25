import type { auditdLogMetadataSchema } from "../formatMetadata/androidAndSystemMetadata.js";
import type { ReadonlySchemaOutput } from "../formatMetadata/primitives.js";
import {
  AuditLogLines,
  auditLogFileSizeLimit,
  malformedAuditLog,
} from "./auditLogLines.js";
import { createHash } from "node:crypto";

import { matchesMagic } from "../binaryContainer.js";
import { boundedList } from "../boundedList.js";
import { err, ok, type Result } from "../result.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import type {
  RegionDecodeFailure,
  RegionDecoder,
} from "../firmware/regionDecoder.js";

const MAX_RECORD_LINE_BYTES = 64 * 1024;
export const AUDITD_LOG_MAX_FILE_BYTES = 1024 * 1024 * 1024 * 4;
export const AUDITD_INLINE_EVENT_LIMIT = 32;
export const AUDITD_INLINE_DIAGNOSTIC_LIMIT = 16;
export const AUDITD_INLINE_EVENT_TYPE_LIMIT = 16;
export const AUDITD_RETAINED_EVENT_LIMIT = 4096;
export const AUDITD_RETAINED_EVENT_SCOPE = `the first ${String(AUDITD_RETAINED_EVENT_LIMIT)} distinct events in file order`;
export const AUDITD_RETAINED_RECORD_LIMIT = 1024;
export const AUDITD_RETAINED_TYPE_LIMIT = 256;
export const AUDITD_ORDERING_NODE_LIMIT = 256;
export const AUDITD_RETAINED_EVENT_TYPE_LIMIT = 64;
export const AUDITD_RETAINED_OMITTED_TYPE_LIMIT = 64;
const HEADER_DECODE_CHUNK = 4096;

const TYPE_PREFIX = Buffer.from("type=", "ascii");
const NODE_PREFIX = Buffer.from("node=", "ascii");

const RECORD_HEADER =
  /^(?:node=(?<node>\S+) )?type=(?<type>\S+) msg=audit\((?<sec>\d+)\.(?<millis>\d{1,3}):(?<serial>\d+)\):(?: (?<body>[\s\S]*))?$/u;
const TRUNCATED_RECORD_HEADER =
  /^(?:node=\S+ )?type=\S+ msg=audit\((?:\d+\.?|\d+\.\d{1,3}(?::(?:\d+\)?)?)?)?$/u;
const TRUNCATED_HEADER_MESSAGE =
  "auditd record header is truncated before its closing `):` delimiter";
const AUDIT_REFERENCE = /audit\((\d+)\.(\d{1,3}):(\d+)\)/u;

type AuditdLogMetadata = ReadonlySchemaOutput<typeof auditdLogMetadataSchema>;
export type AuditRecordDiagnostic =
  AuditdLogMetadata["malformed_lines"][number];
export type AuditEventTypeCount =
  AuditdLogMetadata["event_type_counts"][number];
export type AuditEventSummary = AuditdLogMetadata["events"][number];

export interface AuditdLogInventory {
  readonly metadata: AuditdLogMetadata;
  readonly limitations: readonly string[];
}

interface AuditOrderingIdentity {
  readonly seconds: number;
  readonly millis: number;
  readonly serial: number;
}

const isOrderingIdentityAtLeast = (
  candidate: AuditOrderingIdentity,
  maximum: AuditOrderingIdentity,
): boolean =>
  candidate.seconds !== maximum.seconds
    ? candidate.seconds > maximum.seconds
    : candidate.millis !== maximum.millis
      ? candidate.millis > maximum.millis
      : candidate.serial >= maximum.serial;

interface PendingEvent {
  readonly node: string | undefined;
  readonly millisText: string;
  readonly seconds: number;
  readonly millis: number;
  readonly serial: number;
  recordCount: number;
  readonly typeCounts: Map<string, number>;
  readonly omittedTypeLabels: Set<string>;
  omittedTypeLabelsSaturated: boolean;
  typeOmissionCounted: boolean;
  readonly seenRecords: Set<string>;
  firstLine: number;
  lastLine: number;
  duplicateCount: number;
  interleaved: boolean;
}

const eventId = (event: PendingEvent): string =>
  `${event.node === undefined ? "" : `${identityNode(event.node)} `}${String(event.seconds)}.${event.millisText.padStart(3, "0")}:${String(event.serial)}`;

const sortedCounts = (counts: Map<string, number>): AuditEventTypeCount[] =>
  [...counts]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([type, count]) => typeCount(type, count));

const decodeHeaderBytes = (bytes: Uint8Array): string => {
  let text = "";
  for (let start = 0; start < bytes.length; start += HEADER_DECODE_CHUNK) {
    const codePoints: number[] = [];
    for (const byte of bytes.subarray(start, start + HEADER_DECODE_CHUNK))
      codePoints.push(byte < 0x80 ? byte : 0x100 + byte);
    text += String.fromCodePoint(...codePoints);
  }
  return text;
};

const headerBytes = (text: string): Buffer =>
  Buffer.from(
    Array.from(text, (character) => {
      const code = character.codePointAt(0)!;
      return code < 0x80 ? code : code - 0x100;
    }),
  );

const sourceText = (
  text: string,
): { readonly text: string; readonly hex?: string } => {
  const bytes = headerBytes(text);
  const decoded = decodeUtf8PreservingBomOrNull(bytes);
  return decoded === null
    ? { text: bytes.toString("utf8"), hex: bytes.toString("hex") }
    : { text: decoded };
};

const identityNode = (text: string): string => {
  let encoded = "";
  for (const byte of headerBytes(text))
    encoded +=
      byte > 0x20 && byte < 0x7f && byte !== 0x25
        ? String.fromCharCode(byte)
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  return encoded;
};

const typeCount = (type: string, count: number): AuditEventTypeCount => {
  const label = sourceText(type);
  return label.hex === undefined
    ? { type: label.text, count }
    : { type: label.text, type_hex: label.hex, count };
};

class AuditdLogScanner extends AuditLogLines {
  #recordCount = 0;
  #truncatedHeader = false;
  // not-an-allowance: observed per-type record totals for the whole file; admitted at most AUDITD_RETAINED_TYPE_LIMIT distinct labels, which the scanner tallies rather than refuses.
  readonly #typeCounts = new Map<string, number>();
  // not-an-allowance: distinct record-type labels the tail (events past the window) held past AUDITD_RETAINED_TYPE_LIMIT; a tally reported as an omission.
  #omittedTypeCount = 0;
  readonly #events = new Map<string, PendingEvent>();
  readonly #sampleOrder: string[] = [];
  // not-an-allowance: a tally of the events currently retained in the window, compared with the retention ceiling but never charged against a resource budget.
  #windowEventCount = 0;
  #beyondWindowEventCount = 0;
  #malformedCount = 0;
  // sample-cap: the full malformed count is reported beside a sample of the lines.
  readonly #malformed: AuditRecordDiagnostic[] = [];
  #outOfOrderCount = 0;
  #duplicateCount = 0;
  #typeSampleLimitedEventCount = 0;
  #eventTypeOmittedEventCount = 0;
  #omittedLabelSaturatedEventCount = 0;
  #interleavedEventCount = 0;
  #identityLimitedEventCount = 0;
  readonly #tailEventKeys = new Set<string>();
  #tailOverCount = false;
  #tailIdentityOmitted = false;
  #skippedRecordCount = 0;
  readonly #maxIdentityByNode = new Map<string, AuditOrderingIdentity>();
  #orderingNodeOmitted = false;
  #lastEventKey: string | null = null;

  constructor() {
    super(MAX_RECORD_LINE_BYTES);
  }

  finish(): Result<AuditdLogInventory, RegionDecodeFailure> {
    this.finishPendingLine();
    if (this.#recordCount === 0 && this.#truncatedHeader)
      return err<RegionDecodeFailure>({
        kind: "truncated",
        message: TRUNCATED_HEADER_MESSAGE,
      });
    if (this.lineNumber === 0)
      return malformedAuditLog("file holds no audit records");
    if (this.#recordCount === 0)
      return malformedAuditLog(
        `${String(this.lineNumber)} line(s) were read but none is an auditd record`,
      );

    const limitations = this.#limitations();
    const events = this.#sampleOrder.map((key) =>
      this.#summarize(this.#events.get(key)!),
    );
    if (this.#typeSampleLimitedEventCount > 0)
      limitations.push(
        `${String(AUDITD_INLINE_EVENT_TYPE_LIMIT)} record types are listed per sampled event, ordered by name; ${String(this.#typeSampleLimitedEventCount)} sampled event(s) hold more, so their record_types_omitted counts the omitted type names while record_count counts every record`,
      );
    return ok({
      metadata: {
        kind: "auditd-log",
        line_count: this.lineNumber,
        record_count: this.#recordCount,
        event_count: this.#windowEventCount + this.#beyondWindowEventCount,
        event_count_upper_bound:
          this.#tailOverCount && !this.#tailIdentityOmitted,
        event_count_lower_bound: false,
        event_count_identity_omitted: this.#tailIdentityOmitted,
        event_type_counts: sortedCounts(this.#typeCounts),
        malformed_line_count: this.#malformedCount,
        malformed_lines: this.#malformed,
        omitted_malformed_lines: Math.max(
          0,
          this.#malformedCount - this.#malformed.length,
        ),
        out_of_order_record_count: this.#outOfOrderCount,
        duplicate_record_count: this.#duplicateCount,
        interleaved_event_count: this.#interleavedEventCount,
        events,
        omitted_events:
          this.#windowEventCount + this.#beyondWindowEventCount - events.length,
        trailing_bytes: this.trailingBytes,
      },
      limitations,
    });
  }

  #limitations(): string[] {
    const limitations: string[] = [];
    if (this.#malformedCount > 0)
      limitations.push(
        `${String(this.#malformedCount)} line(s) are not auditd records or name an unparseable event identity; their text is not represented`,
      );
    if (this.#outOfOrderCount > 0)
      limitations.push(
        `${String(this.#outOfOrderCount)} record(s) belong to an event that had already been superseded by a later event on the same node, so the file's own ordering is preserved rather than reordered`,
      );
    if (this.#orderingNodeOmitted)
      limitations.push(
        `ordering is tracked for at most ${String(AUDITD_ORDERING_NODE_LIMIT)} hosts; records of hosts past that cap are not compared with their own earlier events, so out_of_order_record_count is a lower bound`,
      );
    if (this.#duplicateCount > 0)
      limitations.push(
        `${String(this.#duplicateCount)} record(s) repeat a record already seen in the same event, byte for byte; each occurrence is counted and only the first name is retained`,
      );
    if (this.#beyondWindowEventCount > 0 || this.#skippedRecordCount > 0)
      limitations.push(
        `outside ${AUDITD_RETAINED_EVENT_SCOPE}, the totals include ${String(this.#beyondWindowEventCount)} further event run(s) and ${String(this.#skippedRecordCount)} record(s). These records are counted without checking for duplicates. A single event can span multiple runs, so event_count can be an upper bound when the tail interleaves events`,
      );
    if (this.#tailIdentityOmitted)
      limitations.push(
        `the tail met more event identities than it retained past ${String(AUDITD_RETAINED_EVENT_LIMIT)}; past that point a repeated run may be an event already counted, so event_count is neither an upper nor a lower bound and no bound flag is set`,
      );
    else if (this.#tailOverCount)
      limitations.push(
        "the tail repeated an event across a noncontiguous run, so it was counted once per run; event_count is an upper bound, not an exact count",
      );
    if (this.#identityLimitedEventCount > 0)
      limitations.push(
        `duplicate detection retains at most ${String(AUDITD_RETAINED_RECORD_LIMIT)} record digests per event; ${String(this.#identityLimitedEventCount)} record(s) past that limit are counted and tallied by type but no longer checked for repetition, so duplicate_record_count is a lower bound`,
      );
    if (this.#eventTypeOmittedEventCount > 0)
      limitations.push(
        `a retained event's per-type counts stop at ${String(AUDITD_RETAINED_EVENT_TYPE_LIMIT)} distinct types; ${String(this.#eventTypeOmittedEventCount)} event(s) hold types past that, so their record_types omits those labels and record_types_omitted counts the omitted labels while record_count counts every record`,
      );
    if (this.#omittedLabelSaturatedEventCount > 0)
      limitations.push(
        `distinct labels past a retained event's type cap are retained for repetition checks only up to ${String(AUDITD_RETAINED_OMITTED_TYPE_LIMIT)}; ${String(this.#omittedLabelSaturatedEventCount)} event(s) named more, so their record_types_omitted is a lower bound and record_types_omitted_exact is false`,
      );
    if (this.#omittedTypeCount > 0)
      limitations.push(
        `${String(this.#omittedTypeCount)} record(s) past the retained window name a type beyond the ${String(AUDITD_RETAINED_TYPE_LIMIT)} distinct types whose totals are kept, so event_type_counts omits those types although record_count counts every record`,
      );
    limitations.push(
      "records are inventoried by header and record type: key-value fields, hex/escaped values, argument ordering and decoded syscall or permission meanings are not interpreted",
    );

    return limitations;
  }

  protected override skipOversizedLine(): void {
    this.#diagnose(
      this.lineNumber,
      `line exceeds the fixed ${String(MAX_RECORD_LINE_BYTES)}-byte record ceiling`,
      "",
    );
  }

  protected override acceptLine(lineBytes: Buffer): void {
    const line = decodeHeaderBytes(lineBytes);
    if (line.trim() === "") return;
    const match = RECORD_HEADER.exec(line);
    if (match?.groups === undefined) {
      if (this.trailingBytes > 0 && TRUNCATED_RECORD_HEADER.test(line)) {
        this.#truncatedHeader = true;
        this.#diagnose(this.lineNumber, TRUNCATED_HEADER_MESSAGE, line);
        return;
      }
      const reference = AUDIT_REFERENCE.exec(line);
      this.#diagnose(
        this.lineNumber,
        reference === null
          ? "line is not a `type=… msg=audit(<sec>.<millis>:<serial>):` record"
          : "record header is malformed around its audit event identity",
        line,
      );
      return;
    }
    const seconds = Number(match.groups["sec"]);
    const millisText = match.groups["millis"]!;
    const millis = Number(millisText);
    const serial = Number(match.groups["serial"]);
    const node = match.groups["node"];
    const type = match.groups["type"]!;
    if (![seconds, millis, serial].every(Number.isSafeInteger)) {
      this.#diagnose(
        this.lineNumber,
        "audit event identity exceeds the safe integer range",
        line,
      );
      return;
    }

    this.#recordCount += 1;
    const typeCount = this.#typeCounts.get(type);
    if (typeCount !== undefined) this.#typeCounts.set(type, typeCount + 1);
    else if (
      this.#windowEventCount < AUDITD_RETAINED_EVENT_LIMIT ||
      this.#typeCounts.size < AUDITD_RETAINED_TYPE_LIMIT
    )
      this.#typeCounts.set(type, 1);
    else this.#omittedTypeCount += 1;

    const key = occurrenceKey(node, seconds, millis, serial);
    this.#trackOrder(node, { seconds, millis, serial });

    const existing = this.#events.get(key);
    if (
      existing === undefined &&
      this.#windowEventCount >= AUDITD_RETAINED_EVENT_LIMIT
    ) {
      if (this.#lastEventKey !== key) {
        this.#beyondWindowEventCount += 1;
        if (this.#tailEventKeys.has(key)) this.#tailOverCount = true;
        else if (this.#tailEventKeys.size < AUDITD_RETAINED_EVENT_LIMIT)
          this.#tailEventKeys.add(key);
        else this.#tailIdentityOmitted = true;
      }
      this.#skippedRecordCount += 1;
      this.#lastEventKey = key;
      return;
    }

    if (existing !== undefined && this.#lastEventKey !== key) {
      if (!existing.interleaved) this.#interleavedEventCount += 1;
      existing.interleaved = true;
    }
    const event =
      existing ??
      ({
        node,
        millisText,
        seconds,
        millis,
        serial,
        recordCount: 0,
        typeCounts: new Map(),
        typeOmissionCounted: false,
        omittedTypeLabels: new Set(),
        omittedTypeLabelsSaturated: false,
        seenRecords: new Set(),
        firstLine: this.lineNumber,
        lastLine: this.lineNumber,
        duplicateCount: 0,
        interleaved: false,
      } satisfies PendingEvent);
    if (existing === undefined) {
      this.#events.set(key, event);
      this.#windowEventCount += 1;
      if (this.#sampleOrder.length < AUDITD_INLINE_EVENT_LIMIT)
        this.#sampleOrder.push(key);
    }
    this.#lastEventKey = key;

    const recordKey = createHash("sha256").update(lineBytes).digest("base64");
    const duplicate = event.seenRecords.has(recordKey);
    if (duplicate) {
      event.duplicateCount += 1;
      this.#duplicateCount += 1;
    } else {
      if (event.seenRecords.size < AUDITD_RETAINED_RECORD_LIMIT)
        event.seenRecords.add(recordKey);
      else this.#identityLimitedEventCount += 1;
    }
    if (!duplicate) this.#tallyEventType(event, type);
    event.recordCount += 1;
    event.lastLine = this.lineNumber;
  }

  #trackOrder(node: string | undefined, identity: AuditOrderingIdentity): void {
    const nodeKey = node ?? "";
    const maxIdentity = this.#maxIdentityByNode.get(nodeKey);
    if (
      maxIdentity === undefined ||
      isOrderingIdentityAtLeast(identity, maxIdentity)
    ) {
      if (
        maxIdentity !== undefined ||
        this.#maxIdentityByNode.size < AUDITD_ORDERING_NODE_LIMIT
      )
        this.#maxIdentityByNode.set(nodeKey, identity);
      else this.#orderingNodeOmitted = true;
    } else this.#outOfOrderCount += 1;
  }

  #tallyEventType(event: PendingEvent, type: string): void {
    const typeCount = event.typeCounts.get(type);
    if (typeCount !== undefined) event.typeCounts.set(type, typeCount + 1);
    else if (event.typeCounts.size < AUDITD_RETAINED_EVENT_TYPE_LIMIT)
      event.typeCounts.set(type, 1);
    else {
      const known = event.omittedTypeLabels.has(type);
      if (
        !known &&
        event.omittedTypeLabels.size < AUDITD_RETAINED_OMITTED_TYPE_LIMIT
      )
        event.omittedTypeLabels.add(type);
      else if (!known && !event.omittedTypeLabelsSaturated) {
        event.omittedTypeLabelsSaturated = true;
        this.#omittedLabelSaturatedEventCount += 1;
      }
      if (!event.typeOmissionCounted) {
        event.typeOmissionCounted = true;
        this.#eventTypeOmittedEventCount += 1;
      }
    }
  }

  #diagnose(line: number, reason: string, excerpt: string): void {
    this.#malformedCount += 1;
    if (this.#malformed.length >= AUDITD_INLINE_DIAGNOSTIC_LIMIT) return;
    const projected = sourceText(excerpt.slice(0, 200));
    this.#malformed.push(
      projected.hex === undefined
        ? { line, reason, excerpt: projected.text }
        : { line, reason, excerpt: projected.text, excerpt_hex: projected.hex },
    );
  }

  #summarize(event: PendingEvent): AuditEventSummary {
    if (event.typeCounts.size > AUDITD_INLINE_EVENT_TYPE_LIMIT)
      this.#typeSampleLimitedEventCount += 1;
    const listed = boundedList(
      sortedCounts(event.typeCounts),
      AUDITD_INLINE_EVENT_TYPE_LIMIT,
      event.omittedTypeLabels.size,
    );
    const node = event.node === undefined ? undefined : sourceText(event.node);
    return {
      event_id: eventId(event),
      node: node?.text ?? null,
      ...(node?.hex === undefined ? {} : { node_hex: node.hex }),
      event_seconds: event.seconds,
      event_millis: event.millis,
      serial: event.serial,
      record_count: event.recordCount,
      record_types: listed.items,
      record_types_omitted: listed.omitted,
      record_types_omitted_exact: !event.omittedTypeLabelsSaturated,
      first_line: event.firstLine,
      last_line: event.lastLine,
      duplicate_record_count: event.duplicateCount,
      interleaved: event.interleaved,
    };
  }
}

const occurrenceKey = (
  node: string | undefined,
  seconds: number,
  millis: number,
  serial: number,
) =>
  `${node ?? ""}\u0000${String(seconds)}.${String(millis)}:${String(serial)}`;

export const hasAuditdLogRecord = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => {
  if (!matchesMagic(prefix, TYPE_PREFIX) && !matchesMagic(prefix, NODE_PREFIX))
    return false;
  const newline = prefix.indexOf(0x0a);
  const firstLine = decodeHeaderBytes(
    newline < 0 ? prefix : prefix.subarray(0, newline),
  );
  return (
    RECORD_HEADER.test(firstLine) ||
    ((newline >= 0 || prefix.length >= fileSize) &&
      TRUNCATED_RECORD_HEADER.test(firstLine))
  );
};

export const createAuditdLogDecoder = (
  fileBytes: number,
): Result<RegionDecoder<AuditdLogInventory>, RegionDecodeFailure> =>
  auditLogFileSizeLimit(fileBytes, AUDITD_LOG_MAX_FILE_BYTES) ??
  ok(new AuditdLogScanner());
