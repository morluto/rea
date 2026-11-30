import { boundedList } from "../boundedList.js";
import { isRecord } from "../../kernel/isRecord.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import {
  jsonValueSchema,
  jsonValueValidationIssue,
  type JsonValue,
} from "../jsonValue.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import type {
  OtlpDiagnostic,
  OtlpResource,
  OtlpScope,
  OtlpSpan,
  OtlpTrace,
  OtlpTraceArtifact,
} from "./otlpTrace.js";
import {
  OTLP_TRACE_DEFAULT_ATTRIBUTES,
  OTLP_TRACE_MAX_DIAGNOSTICS,
  OTLP_TRACE_DEFAULT_SPANS,
} from "./otlpTrace.js";

type Json = unknown;

interface RawCapture {
  readonly pointer: string;
  readonly lossyNumber?: (holder: object, key: string) => boolean;
  problem?: string;
  /** A recorded value that was kept but could not be fully interpreted. */
  readonly damaged?: (message: string) => void;
}

/** Preserve a rejected value, or refuse the inventory if Evidence cannot hold it. */
const retainedRaw = (
  value: Json,
  capture: RawCapture,
  context: "attribute" | "timestamp",
): JsonValue | null => {
  const issue = jsonValueValidationIssue(
    context === "attribute"
      ? { spans: [{ attributes: [{ int_value_raw: value }] }] }
      : { spans: [{ start_time_unix_nano_raw: value }] },
  );
  if (issue !== undefined) {
    capture.problem ??= `Rejected value at ${capture.pointer} cannot fit in Evidence: ${issue}`;
    return null;
  }
  const parsed = jsonValueSchema.safeParse(value);
  if (!parsed.success) {
    capture.problem ??= `Rejected value at ${capture.pointer} cannot be represented as JSON in Evidence.`;
    return null;
  }
  return parsed.data;
};

/** A repeated field may be omitted when it is empty; a wrong-typed value stays unknown. */
const elementCount = (value: Json): number | null => {
  if (!isRecord(value)) return null;
  if (value.values === undefined) return 0;
  return Array.isArray(value.values) ? value.values.length : null;
};

/** A value retained as raw evidence is refused when JSON.parse rounded it into
 * an integer, which would otherwise report a number the export never held. */
const retainedNumber = (
  rawValue: Json,
  kind: string,
  capture: RawCapture,
): boolean => {
  if (!isRecord(rawValue)) return false;
  const value = rawValue[kind];
  if (typeof value !== "number" || !Number.isInteger(value)) return false;
  if (capture.lossyNumber?.(rawValue, kind) !== true) return false;
  capture.problem ??= `The numeric ${kind} at ${capture.pointer} cannot be verified exactly within the numeric limits; use the verified source file.`;
  return true;
};

/** OTLP JSON encodes 64-bit integers as decimal strings. */
const UINT64_MAX = (1n << 64n) - 1n;
const INT64_MAX = (1n << 63n) - 1n;
const INT64_MIN = -(1n << 63n);
// The longest 64-bit value is 20 digits (19 with a sign). Bounding the digit
// count first keeps BigInt off arbitrary-length input, whose conversion cost
// grows with the digits.
const INT64_MAX_DIGITS = 20;

/** Bound the exponent before expanding it, so a spelling such as "1e999999999"
 * cannot drive a large String.repeat. */
const MAX_INT64_EXPONENT = 64;
const PROTOJSON_INTEGER =
  /^(-?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/u;

/** The ProtoJSON mapping accepts every JSON number spelling for 64-bit
 * integers, including quoted exponent and fractional forms; the value itself
 * stays exact because a quoted number never passed through JSON.parse. */
const expandProtoJsonInteger = (source: string): string | null => {
  const match = PROTOJSON_INTEGER.exec(source);
  if (match === null) return null;
  const fraction = match[3] ?? "";
  const exponent = Number(match[4] ?? "0");
  if (
    !Number.isSafeInteger(exponent) ||
    Math.abs(exponent) > MAX_INT64_EXPONENT
  )
    return null;
  const digits = `${match[2]}${fraction}`.replace(/^0+/u, "");
  const shift = exponent - fraction.length;
  if (digits === "") return "0";
  let integer: string;
  if (shift >= 0) {
    if (digits.length + shift > INT64_MAX_DIGITS + 1) return null;
    integer = `${digits}${"0".repeat(shift)}`;
  } else {
    const removed = -shift;
    if (removed >= digits.length || !/^0*$/u.test(digits.slice(-removed)))
      return null;
    integer = digits.slice(0, -removed);
  }
  return match[1] === "-" && integer !== "0" ? `-${integer}` : integer;
};

const readProtoJsonInteger = (
  value: Json,
  unsigned: boolean,
): string | null => {
  if (typeof value === "string") {
    if (value.length > 256) return null;
    const integer = expandProtoJsonInteger(value);
    if (integer === null || (unsigned && integer.startsWith("-"))) return null;
    return integer;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    if (unsigned && value < 0) return null;
    return BigInt(value).toString();
  }
  return null;
};

const readUInt64 = (value: Json): string | null => {
  const parsed = readProtoJsonInteger(value, true);
  return parsed === null || BigInt(parsed) > UINT64_MAX ? null : parsed;
};

/** OTLP intValue is a signed 64-bit integer. */
const readInt64 = (value: Json): string | null => {
  const parsed = readProtoJsonInteger(value, false);
  return parsed === null ||
    BigInt(parsed) > INT64_MAX ||
    BigInt(parsed) < INT64_MIN
    ? null
    : parsed;
};

/** The JSON mapping permits id fields as either hex strings or base64 bytes. */
const readHexId = (value: Json, bytes: number): string | null => {
  const id = readIdBytes(value, bytes);
  // trace.proto declares an all-zero trace_id or span_id invalid, and the
  // zero value is what a producer emits when it never assigned one.
  return id === null || /^0+$/u.test(id) ? null : id;
};

/** Read an id without judging its value; a parent's zero means "no parent". */
const readIdBytes = (value: Json, bytes: number): string | null => {
  if (typeof value !== "string" || value.length === 0) return null;
  if (new RegExp(`^[0-9a-fA-F]{${bytes * 2}}$`, "u").test(value))
    return value.toLowerCase();
  if (
    new RegExp(
      `^[A-Za-z0-9+/]{${Math.ceil((bytes * 4) / 3)}}={0,2}$`,
      "u",
    ).test(value)
  ) {
    const decoded = Buffer.from(value, "base64");
    return decoded.length === bytes ? decoded.toString("hex") : null;
  }
  return null;
};

const kindName = (value: Json): OtlpSpan["kind"] => {
  switch (value) {
    case 1:
      return "internal";
    case 2:
      return "server";
    case 3:
      return "client";
    case 4:
      return "producer";
    case 5:
      return "consumer";
    case 0:
      return "unspecified";
    default:
      return typeof value === "number" ? "unknown-kind" : "unspecified";
  }
};

const statusCode = (value: Json): OtlpSpan["status_code"] => {
  // OTLP's JSON mapping leaves an omitted code at its zero value, which the
  // proto declares as UNSET.
  if (value === undefined) return "unset";
  switch (value) {
    case 1:
      return "ok";
    case 2:
      return "error";
    case 0:
      return "unset";
    default:
      return "unknown-code";
  }
};

type Attribute =
  | OtlpSpan["attributes"][number]
  | { key: null; value_kind: "empty"; string_value_raw: JsonValue | null };

/** ProtoJSON accepts standard and URL-safe base64, with or without padding. */
const protoJsonBytesLength = (value: string): number | null => {
  if (/[^A-Za-z0-9+/_=-]/u.test(value) || /=[^=]|===/u.test(value)) return null;
  if (/[+/]/u.test(value) && /[-_]/u.test(value)) return null;
  const end = value.indexOf("=");
  const symbols = end === -1 ? value.length : end;
  if (symbols % 4 === 1 || (end !== -1 && value.length % 4 !== 0)) return null;
  return Math.floor((symbols * 3) / 4);
};

/** The members AnyValue declares, in the order OTLP's own JSON mapping lists. */
const ANY_VALUE_MEMBERS = [
  "stringValue",
  "boolValue",
  "intValue",
  "doubleValue",
  "bytesValue",
  "arrayValue",
  "kvlistValue",
] as const;

export const selectedOtlpAnyValue = (value: Record<string, unknown>) =>
  ANY_VALUE_MEMBERS.find((member) => Object.hasOwn(value, member));

export const isOtlpAttribute = (
  entry: unknown,
): entry is Record<string, unknown> & { key: string } =>
  isRecord(entry) && typeof entry.key === "string";

/** Check an attribute collection once, naming the reasons a value cannot be read. */
const attributeCollectionProblem = (value: unknown): "collection" | undefined =>
  value === undefined || Array.isArray(value) ? undefined : "collection";

/**
 * Retain a recorded entry whose key is missing or not a string. The entry stays
 * in the attribute list with its raw source so an unreadable attribute is not
 * reported as an ordinary omission.
 */
const rejectedAttribute = (entry: Json, capture: RawCapture): Attribute => ({
  key: null,
  value_kind: "empty",
  string_value_raw: retainedRaw(entry, capture, "attribute"),
});

const readAttribute = (
  key: string,
  rawValue: Json,
  capture: RawCapture,
): Attribute => {
  const empty = { key } as const;
  if (!isRecord(rawValue)) return { ...empty, value_kind: "empty" };
  const kind = selectedOtlpAnyValue(rawValue);
  const value = kind === undefined ? undefined : rawValue[kind];
  switch (kind) {
    case "stringValue":
      if (retainedNumber(rawValue, kind, capture))
        return { ...empty, value_kind: "string" };
      return {
        ...empty,
        value_kind: "string",
        string_value: typeof value === "string" ? value : null,
        // A non-string value is still what the export recorded; dropping it
        // would make a damaged attribute read as an ordinary omission.
        string_value_raw:
          typeof value === "string"
            ? null
            : retainedRaw(value, capture, "attribute"),
      };
    case "boolValue":
      if (retainedNumber(rawValue, kind, capture))
        return { ...empty, value_kind: "bool" };
      return {
        ...empty,
        value_kind: "bool",
        bool_value: typeof value === "boolean" ? value : null,
        bool_value_raw:
          typeof value === "boolean"
            ? null
            : retainedRaw(value, capture, "attribute"),
      };
    case "intValue": {
      if (capture.lossyNumber?.(rawValue, kind) === true) {
        capture.problem ??= `The numeric intValue at ${capture.pointer} cannot be verified exactly within the numeric limits; use the verified source file.`;
        return { ...empty, value_kind: "int" };
      }
      const parsed = readInt64(value);
      return {
        ...empty,
        value_kind: "int",
        int_value: parsed,
        // An int64 the inventory cannot read is still evidence the export
        // recorded; a null alone would read as an omitted value.
        int_value_raw:
          parsed === null ? retainedRaw(value, capture, "attribute") : null,
      };
    }
    case "doubleValue": {
      const finite = typeof value === "number" && Number.isFinite(value);
      return {
        ...empty,
        value_kind: "double",
        double_value: finite ? value : null,
        // OTLP JSON spells NaN and both infinities as strings, and an overflowed
        // exponent arrives as a non-finite number; both are recorded values.
        double_value_raw: finite
          ? null
          : retainedRaw(value, capture, "attribute"),
      };
    }
    case "bytesValue": {
      if (retainedNumber(rawValue, kind, capture))
        return { ...empty, value_kind: "bytes" };
      const text = typeof value === "string" ? value : undefined;
      const length = text === undefined ? null : protoJsonBytesLength(text);
      if (text !== undefined && length === null)
        capture.damaged?.(
          `The bytesValue at ${capture.pointer} is not valid ProtoJSON base64, so its decoded length is unknown; the source text is retained.`,
        );
      return {
        ...empty,
        value_kind: "bytes",
        bytes_length: length,
        bytes_base64: text ?? null,
        bytes_value_raw:
          text === undefined ? retainedRaw(value, capture, "attribute") : null,
      };
    }
    case "arrayValue":
      return {
        ...empty,
        value_kind: "array",
        element_count: elementCount(value),
      };
    case "kvlistValue":
      return {
        ...empty,
        value_kind: "key-value-list",
        element_count: elementCount(value),
      };
    default:
      return { ...empty, value_kind: "empty" };
  }
};

type Problem = {
  code: OtlpDiagnostic["code"];
  message: string;
  pointer?: string;
};

type InventoryBudget = {
  spans: number;
  maxSpans: number;
  maxAttributes: number;
};

export const readOtlpSpanIds = (record: Record<string, unknown>) => {
  const traceId = readHexId(record.traceId, 16);
  const spanId = readHexId(record.spanId, 8);
  return traceId === null || spanId === null ? undefined : { traceId, spanId };
};

const readDropCount = (
  value: unknown,
  lossy: boolean,
  report: () => void,
): number | undefined => {
  if (value === undefined || value === null) return undefined;
  const exact =
    typeof value === "string"
      ? expandProtoJsonInteger(value)
      : typeof value === "number" && Number.isInteger(value)
        ? String(value)
        : null;
  if (
    !lossy &&
    exact !== null &&
    Number(exact) <= 0xffffffff &&
    Number(exact) >= 0
  )
    return Number(exact);
  report();
  return undefined;
};

type ParsedSpan =
  | {
      ok: false;
      problems: readonly Problem[];
      limitReached?: boolean;
      fatalProblem?: string;
    }
  | {
      ok: true;
      span: OtlpSpan;
      problems: readonly Problem[];
      attributesDropped: number;
    };

const parseSpan = (
  record: Record<string, Json>,
  context: {
    readonly pointer: string;
    readonly resourceIndex: number;
    readonly scopeIndex: number;
    readonly budget: InventoryBudget;
    readonly lossyNumber:
      | ((holder: object, key: string) => boolean)
      | undefined;
  },
): ParsedSpan => {
  const { pointer, resourceIndex, scopeIndex, budget, lossyNumber } = context;
  const ids = readOtlpSpanIds(record);
  if (ids === undefined)
    return {
      ok: false,
      problems: [
        {
          code: "invalid-record",
          pointer,
          message: `Span at ${pointer} has an invalid traceId or spanId.`,
        },
      ],
    };
  const { traceId, spanId } = ids;
  budget.spans += 1;
  if (budget.spans > budget.maxSpans)
    return {
      ok: false,
      limitReached: true,
      problems: [
        {
          code: "span-limit-exceeded",
          pointer,
          message: `Span at ${pointer} exceeds the ${String(budget.maxSpans)}-span allowance and was not inventoried.`,
        },
      ],
    };
  const problems: Problem[] = [];
  // A numeric parentSpanId above 2^53 is rounded by JSON.parse, so the value in
  // hand is no longer what the file recorded; timestamps get the same guard.
  if (lossyNumber?.(record, "parentSpanId") === true)
    return {
      ok: false,
      problems: [],
      fatalProblem: `A numeric parentSpanId at ${pointer} cannot be verified exactly within the numeric limits; use the verified source file.`,
    };
  const parentSpanId = readIdBytes(record.parentSpanId, 8);
  // An empty parentSpanId is the OTLP zero value, which declares no parent.
  const parentRecorded =
    record.parentSpanId !== undefined &&
    record.parentSpanId !== null &&
    record.parentSpanId !== "";
  const parentState =
    !parentRecorded || parentSpanId === "0000000000000000"
      ? "absent"
      : parentSpanId === null
        ? "invalid"
        : "valid";
  const rawValue = record.parentSpanId ?? null;
  // The raw value is nested beneath the inventory's spans array and span object.
  // Validate in that actual context before Evidence clones the result.
  const parentIssue =
    typeof rawValue === "object" && rawValue !== null
      ? jsonValueValidationIssue({ spans: [{ parent_span_id_raw: rawValue }] })
      : undefined;
  if (parentIssue !== undefined)
    return {
      ok: false,
      problems: [],
      fatalProblem: `Parent value at ${pointer}/parentSpanId cannot fit in Evidence: ${parentIssue}`,
    };
  const rawParent = jsonValueSchema.safeParse(rawValue);
  if (parentState === "invalid")
    problems.push({
      code: "invalid-record",
      pointer,
      message: `Span ${spanId} at ${pointer} records a parentSpanId that is not an 8-byte span id; the damaged link is reported as unreadable rather than as an absent parent.`,
    });
  if (
    lossyNumber?.(record, "startTimeUnixNano") === true ||
    lossyNumber?.(record, "endTimeUnixNano") === true
  )
    return {
      ok: false,
      problems: [],
      fatalProblem: `A numeric timestamp at ${pointer} cannot be verified exactly within the numeric limits; use the verified source file.`,
    };
  const startTime = readUInt64(record.startTimeUnixNano);
  const endTime = readUInt64(record.endTimeUnixNano);
  const capture: RawCapture = {
    pointer,
    ...(lossyNumber === undefined ? {} : { lossyNumber }),
    damaged: (message) =>
      problems.push({ code: "invalid-record", pointer, message }),
  };
  // A timestamp the inventory cannot read is kept as recorded so callers can
  // tell a damaged value from an omitted one and still recover the original.
  const startTimeRaw =
    startTime === null && record.startTimeUnixNano !== undefined
      ? retainedRaw(record.startTimeUnixNano, capture, "timestamp")
      : null;
  const endTimeRaw =
    endTime === null && record.endTimeUnixNano !== undefined
      ? retainedRaw(record.endTimeUnixNano, capture, "timestamp")
      : null;
  if (
    (startTime === null && record.startTimeUnixNano !== undefined) ||
    (endTime === null && record.endTimeUnixNano !== undefined)
  )
    problems.push({
      code: "invalid-record",
      pointer,
      message: `Span ${spanId} at ${pointer} records a timestamp outside the uint64 range; it is retained as recorded in the *_raw fields and no duration is derived from it.`,
    });
  let duration: string | null = null;
  if (startTime !== null && endTime !== null) {
    const delta = BigInt(endTime) - BigInt(startTime);
    if (delta < 0n)
      problems.push({
        code: "invalid-time-interval",
        pointer,
        message: `Span ${spanId} at ${pointer} ends before it starts; the recorded timestamps are preserved but no duration is derived.`,
      });
    else duration = delta.toString();
  }
  const rawAttributes: readonly Json[] = Array.isArray(record.attributes)
    ? record.attributes
    : [];
  // Apply the allowance before validating: an entry past the limit is proven
  // omitted and must not validate, retain, or fail the import on its own.
  const retainedSpan = boundedList(rawAttributes, budget.maxAttributes);
  const bounded = {
    items: retainedSpan.items.map((entry): Json | Attribute =>
      isOtlpAttribute(entry) ? entry : rejectedAttribute(entry, capture),
    ),
    omitted: retainedSpan.omitted,
  };
  const attributes = spanAttributes(bounded.items, capture);
  if (capture.problem !== undefined)
    return { ok: false, problems: [], fatalProblem: capture.problem };
  const attributesDropped = bounded.omitted;
  if (attributesDropped > 0)
    problems.push({
      code: "attribute-limit-exceeded",
      pointer,
      message: `Span ${spanId} at ${pointer} dropped ${attributesDropped} attributes beyond the ${String(budget.maxAttributes)}-attribute per-span allowance.`,
    });
  const damagedField = (field: string) =>
    problems.push({
      code: "invalid-record",
      pointer: `${pointer}/${field}`,
      message: `Span ${spanId} at ${pointer} records a malformed ${field} field.`,
    });
  const status = isRecord(record.status) ? record.status : undefined;
  if (record.name != null && typeof record.name !== "string")
    damagedField("name");
  if (record.status != null && status === undefined) damagedField("status");
  if (status?.message != null && typeof status.message !== "string")
    damagedField("status/message");
  if (record.events != null && !Array.isArray(record.events))
    damagedField("events");
  if (record.links != null && !Array.isArray(record.links))
    damagedField("links");
  if (attributeCollectionProblem(record.attributes) !== undefined)
    damagedField("attributes");
  const rejected = bounded.items.filter((entry) => !isOtlpAttribute(entry));
  if (rejected.length > 0)
    problems.push({
      code: "invalid-record",
      pointer: `${pointer}/attributes`,
      message: `Span ${spanId} at ${pointer} records ${String(rejected.length)} attribute ${rejected.length === 1 ? "entry" : "entries"} that carry no string key; each is retained with its source value.`,
    });
  const dropCount = (field: string) =>
    readDropCount(record[field], lossyNumber?.(record, field) === true, () =>
      damagedField(field),
    );
  const droppedEvents = dropCount("droppedEventsCount");
  const droppedLinks = dropCount("droppedLinksCount");
  const droppedAttributes = dropCount("droppedAttributesCount");
  const span: OtlpSpan = {
    span_id: spanId,
    trace_id: traceId,
    parent_span_id: parentSpanId,
    parent_span_id_state: parentState,
    parent_span_id_raw: rawParent.success ? rawParent.data : null,
    name: typeof record.name === "string" ? record.name : "",
    kind: kindName(record.kind),
    start_time_unix_nano: startTime,
    start_time_unix_nano_raw: startTimeRaw,
    end_time_unix_nano: endTime,
    end_time_unix_nano_raw: endTimeRaw,
    duration_nano: duration,
    status_code:
      status === undefined && record.status != null
        ? "unknown-code"
        : statusCode(status?.code),
    status_message:
      typeof status?.message === "string" && status.message.length > 0
        ? status.message
        : null,
    resource_index: resourceIndex,
    scope_index: scopeIndex,
    attributes,
    ...(attributesDropped === 0
      ? {}
      : { attributes_omitted: attributesDropped }),
    event_count: Array.isArray(record.events) ? record.events.length : 0,
    link_count: Array.isArray(record.links) ? record.links.length : 0,
    ...(droppedEvents === undefined
      ? {}
      : { dropped_events_count: droppedEvents }),
    ...(droppedLinks === undefined
      ? {}
      : { dropped_links_count: droppedLinks }),
    ...(droppedAttributes === undefined
      ? {}
      : { dropped_attributes_count: droppedAttributes }),
    source_pointer: pointer,
  };
  return { ok: true, span, problems, attributesDropped };
};

const spanAttributes = (
  entries: readonly (Json | Attribute)[],
  capture: RawCapture,
): Attribute[] => {
  const parsed: Attribute[] = [];
  for (const entry of entries) {
    if (isOtlpAttribute(entry))
      parsed.push(readAttribute(entry.key, entry.value, capture));
    else if (isRecord(entry) && "value_kind" in entry)
      parsed.push(entry as Attribute);
  }
  return parsed;
};

const stringServiceName = (entry: Json): string | undefined => {
  if (!isRecord(entry) || entry.key !== "service.name") return undefined;
  const value = entry.value;
  return isRecord(value) && typeof value.stringValue === "string"
    ? value.stringValue
    : undefined;
};

/**
 * The service.name entry whose string value the resource reports as
 * `service_name`. Both the derived field and the retained attribute list take
 * their answer from here, so exactly one entry moves from the list to the
 * field and any other service.name stays visible as evidence.
 */
export const selectedOtlpServiceNameIndex = (
  attributes: readonly unknown[],
): number =>
  attributes.findIndex((entry) => stringServiceName(entry) !== undefined);

const resourceServiceName = (resource: Json): string | null => {
  if (!isRecord(resource) || !Array.isArray(resource.attributes)) return null;
  return (
    stringServiceName(
      resource.attributes[selectedOtlpServiceNameIndex(resource.attributes)],
    ) ?? null
  );
};

/** Retain one bounded set of attributes for each inventoried resource. */
const resourceAttributes = (
  resource: Json,
  capture: RawCapture,
  maxAttributes: number,
): { attributes: Attribute[]; dropped: number; rejected: number } => {
  if (!isRecord(resource) || !Array.isArray(resource.attributes))
    return { attributes: [], dropped: 0, rejected: 0 };
  // Only the selected entry is repeated by `service_name`. The rest stay here:
  // a non-string service.name is evidence the derived field cannot hold, and a
  // second string one is a value the name the field reports does not carry.
  const selectedIndex = selectedOtlpServiceNameIndex(resource.attributes);
  const candidates = resource.attributes.filter(
    (_, index) => index !== selectedIndex,
  );
  // Apply the allowance before validating: an entry past the limit is proven
  // omitted and must not validate, retain, or fail the import on its own.
  const retainedResource = boundedList(candidates, maxAttributes);
  const bounded = {
    items: retainedResource.items.map((entry): Json | Attribute =>
      isOtlpAttribute(entry) ? entry : rejectedAttribute(entry, capture),
    ),
    omitted: retainedResource.omitted,
  };
  return {
    attributes: spanAttributes(bounded.items, capture),
    dropped: bounded.omitted,
    rejected: bounded.items.filter((entry) => !isOtlpAttribute(entry)).length,
  };
};

/** Retain a bounded prefix before constructing diagnostic messages and hashes. */
class ProblemCollector {
  readonly retained: Problem[] = [];
  omitted = 0;

  add(create: () => Problem): void {
    if (this.retained.length >= OTLP_TRACE_MAX_DIAGNOSTICS) {
      this.omitted += 1;
      return;
    }
    this.retained.push(create());
  }
}

type Walked = {
  spans: OtlpSpan[];
  resources: OtlpResource[];
  scopes: OtlpScope[];
  droppedRecords: number;
  spansTruncated: boolean;
  attributesTruncated: boolean;
  resourceAttributesTruncated: boolean;
};

const walkResourceSpans = (
  envelope: unknown,
  budget: InventoryBudget,
  problems: ProblemCollector,
  lossyNumber?: (holder: object, key: string) => boolean,
): { walked: Walked; unsupported: boolean; problem?: string } => {
  const walked: Walked = {
    spans: [],
    resources: [],
    scopes: [],
    droppedRecords: 0,
    spansTruncated: false,
    attributesTruncated: false,
    resourceAttributesTruncated: false,
  };
  if (!isRecord(envelope) || !Array.isArray(envelope.resourceSpans))
    return { walked, unsupported: true };
  for (const [
    resourceIndex,
    resourceSpans,
  ] of envelope.resourceSpans.entries()) {
    if (!isRecord(resourceSpans)) {
      walked.droppedRecords += 1;
      problems.add(() => ({
        code: "invalid-record",
        pointer: `/resourceSpans/${resourceIndex}`,
        message: `Resource group at /resourceSpans/${resourceIndex} is not an object and was not inventoried.`,
      }));
      continue;
    }
    let resourceRef: number | undefined;
    const serviceName = resourceServiceName(resourceSpans.resource);
    const capture: RawCapture = {
      pointer: `/resourceSpans/${resourceIndex}/resource/attributes`,
      ...(lossyNumber === undefined ? {} : { lossyNumber }),
      damaged: (message) =>
        problems.add(() => ({
          code: "invalid-record",
          pointer: `/resourceSpans/${resourceIndex}/resource/attributes`,
          message,
        })),
    };
    const {
      attributes: resourceFacts,
      dropped: resourceDropped,
      rejected: resourceRejected,
    } = resourceAttributes(
      resourceSpans.resource,
      capture,
      budget.maxAttributes,
    );
    if (capture.problem !== undefined)
      return { walked, unsupported: false, problem: capture.problem };
    if (resourceDropped > 0) walked.resourceAttributesTruncated = true;
    const resource = isRecord(resourceSpans.resource)
      ? resourceSpans.resource
      : undefined;
    if (
      resource !== undefined &&
      attributeCollectionProblem(resource.attributes) !== undefined
    )
      problems.add(() => ({
        code: "invalid-record",
        pointer: `/resourceSpans/${resourceIndex}/resource/attributes`,
        message: "Resource records a malformed attributes field.",
      }));
    if (resourceRejected > 0)
      problems.add(() => ({
        code: "invalid-record",
        pointer: `/resourceSpans/${resourceIndex}/resource/attributes`,
        message: `Resource records ${String(resourceRejected)} attribute ${resourceRejected === 1 ? "entry" : "entries"} that carry no string key; each is retained with its source value.`,
      }));
    const droppedAttributes = readDropCount(
      resource?.droppedAttributesCount,
      resource !== undefined &&
        lossyNumber?.(resource, "droppedAttributesCount") === true,
      () =>
        problems.add(() => ({
          code: "invalid-record",
          pointer: `/resourceSpans/${resourceIndex}/resource/droppedAttributesCount`,
          message: "Resource records a malformed droppedAttributesCount field.",
        })),
    );
    // OTLP omits an empty repeated field, so a missing scopeSpans is an empty
    // collection rather than damage; only a present non-array value is.
    if (resourceSpans.scopeSpans === undefined) continue;
    if (!Array.isArray(resourceSpans.scopeSpans)) {
      walked.droppedRecords += 1;
      problems.add(() => ({
        code: "invalid-record",
        pointer: `/resourceSpans/${resourceIndex}/scopeSpans`,
        message: `Resource group at /resourceSpans/${resourceIndex} carries a scopeSpans value that is not an array; its spans were not inventoried.`,
      }));
      continue;
    }
    for (const [scopeIndex, scopeSpans] of resourceSpans.scopeSpans.entries()) {
      if (!isRecord(scopeSpans)) {
        walked.droppedRecords += 1;
        problems.add(() => ({
          code: "invalid-record",
          pointer: `/resourceSpans/${resourceIndex}/scopeSpans/${scopeIndex}`,
          message: `Scope group at /resourceSpans/${resourceIndex}/scopeSpans/${scopeIndex} is not an object and was not inventoried.`,
        }));
        continue;
      }
      const scopeRecord = isRecord(scopeSpans.scope)
        ? scopeSpans.scope
        : undefined;
      // A value recorded as something other than a string is still evidence the
      // export carried it: null alone would read as an omitted name.
      const scopeCapture: RawCapture = {
        pointer: `/resourceSpans/${resourceIndex}/scopeSpans/${scopeIndex}/scope`,
        ...(lossyNumber === undefined ? {} : { lossyNumber }),
        damaged: (message) =>
          problems.add(() => ({
            code: "invalid-record",
            pointer: `/resourceSpans/${resourceIndex}/scopeSpans/${scopeIndex}/scope`,
            message,
          })),
      };
      const scopeName = scopeRecord?.name;
      const scopeVersion = scopeRecord?.version;
      const scope = {
        name: typeof scopeName === "string" ? scopeName : null,
        name_raw:
          scopeName === undefined || typeof scopeName === "string"
            ? null
            : retainedRaw(scopeName, scopeCapture, "attribute"),
        version: typeof scopeVersion === "string" ? scopeVersion : null,
        version_raw:
          scopeVersion === undefined || typeof scopeVersion === "string"
            ? null
            : retainedRaw(scopeVersion, scopeCapture, "attribute"),
      };
      if (scopeCapture.problem !== undefined)
        return { walked, unsupported: false, problem: scopeCapture.problem };
      if (scopeSpans.spans === undefined) continue;
      if (!Array.isArray(scopeSpans.spans)) {
        walked.droppedRecords += 1;
        problems.add(() => ({
          code: "invalid-record",
          pointer: `/resourceSpans/${resourceIndex}/scopeSpans/${scopeIndex}/spans`,
          message: `Scope at /resourceSpans/${resourceIndex}/scopeSpans/${scopeIndex} carries a spans value that is not an array; its spans were not inventoried.`,
        }));
        continue;
      }
      let scopeRef: number | undefined;
      for (const [spanIndex, record] of scopeSpans.spans.entries()) {
        const pointer = `/resourceSpans/${resourceIndex}/scopeSpans/${scopeIndex}/spans/${spanIndex}`;
        if (!isRecord(record)) {
          walked.droppedRecords += 1;
          problems.add(() => ({
            code: "invalid-record",
            pointer,
            message: `Span entry at ${pointer} is not an object and was not inventoried.`,
          }));
          continue;
        }
        const parsed = parseSpan(record, {
          pointer,
          resourceIndex: resourceRef ?? walked.resources.length,
          scopeIndex: scopeRef ?? walked.scopes.length,
          budget,
          lossyNumber,
        });
        if (!parsed.ok) {
          if (parsed.fatalProblem !== undefined)
            return { walked, unsupported: false, problem: parsed.fatalProblem };
          if (parsed.limitReached) walked.spansTruncated = true;
          walked.droppedRecords += 1;
          for (const problem of parsed.problems) problems.add(() => problem);
          continue;
        }
        if (resourceRef === undefined) {
          resourceRef = walked.resources.length;
          walked.resources.push({
            source_pointer: `/resourceSpans/${resourceIndex}`,
            service_name: serviceName,
            attributes: resourceFacts,
            ...(resourceDropped === 0
              ? {}
              : { attributes_omitted: resourceDropped }),
            ...(droppedAttributes === undefined
              ? {}
              : { dropped_attributes_count: droppedAttributes }),
          });
        }
        if (scopeRef === undefined) {
          scopeRef = walked.scopes.length;
          walked.scopes.push({
            source_pointer: `/resourceSpans/${resourceIndex}/scopeSpans/${scopeIndex}`,
            resource_index: resourceRef,
            ...scope,
          });
        }
        walked.spans.push(parsed.span);
        if (parsed.attributesDropped > 0) walked.attributesTruncated = true;
        for (const problem of parsed.problems) problems.add(() => problem);
      }
    }
  }
  return { walked, unsupported: false };
};

const diagnostic = (
  code: OtlpDiagnostic["code"],
  pointer: string,
  message: string,
): OtlpDiagnostic => ({
  diagnostic_id: `otlp_diagnostic_${digestCanonicalValue([code, pointer, message])}`,
  source_pointer: pointer,
  code,
  message,
});

const LIMITATIONS = [
  "Recording completeness is unknown: a caller-supplied export may omit spans, and an absent span never proves a step did not occur.",
  "Timestamps are reported exactly as recorded. Clock domains, skew and monotonic guarantees are not established and no correction is applied.",
  "Only the OTLP JSON encoding is decoded. Protobuf exports and live collector or observability-backend queries are not supported.",
  "Derived durations describe recorded start and end timestamps only; they are not measurements of the underlying operation.",
] as const;

export const parseOtlpTrace = (
  document: unknown,
  artifact: OtlpTraceArtifact,
  options?: {
    readonly lossyNumber?: (holder: object, key: string) => boolean;
    readonly maxSpans?: number;
    readonly maxAttributes?: number;
  },
): { ok: true; value: OtlpTrace } | { ok: false; problem: string } => {
  const budget: InventoryBudget = {
    spans: 0,
    maxSpans: options?.maxSpans ?? OTLP_TRACE_DEFAULT_SPANS,
    maxAttributes: options?.maxAttributes ?? OTLP_TRACE_DEFAULT_ATTRIBUTES,
  };
  const problems = new ProblemCollector();
  const { walked, unsupported, problem } = walkResourceSpans(
    document,
    budget,
    problems,
    options?.lossyNumber,
  );
  if (unsupported)
    return {
      ok: false,
      problem:
        "The document is not an OTLP JSON trace export with a resourceSpans array.",
    };
  if (problem !== undefined) return { ok: false, problem };
  const byId = new Map<string, OtlpSpan>();

  // A parent link is only meaningful inside its own trace: the same span id may
  // legitimately appear under different trace ids, and a parent recorded only
  // in another trace is not this span's parent.
  const spanKey = (traceId: string, spanId: string): string =>
    `${traceId}:${spanId}`;
  for (const span of walked.spans) {
    const key = spanKey(span.trace_id, span.span_id);
    if (byId.has(key)) {
      problems.add(() => ({
        code: "duplicate-span-id",
        pointer: span.source_pointer,
        message: `Span id ${span.span_id} appears more than once within trace ${span.trace_id}; the later record at ${span.source_pointer} is retained and the earlier one remains recorded here only.`,
      }));
    }
    byId.set(key, span);
  }
  // A missing parent is a claim about absence, so it needs the whole export
  // examined. When the span allowance stops the inventory, a parent may be
  // present in the source but skipped, and byId cannot tell the two apart.
  // Report no missing parents then; the limitation states why.
  const orphanParents = new Map<string, string>();
  if (!walked.spansTruncated) {
    // Keys carry the trace id so two traces cannot suppress each other's
    // missing-parent report; only the span id is part of the public result.
    for (const span of walked.spans) {
      const parent = span.parent_span_id;
      if (parent === null || parent === "0000000000000000") continue;
      if (parent === span.span_id)
        problems.add(() => ({
          code: "self-parent",
          pointer: span.source_pointer,
          message: `Span ${span.span_id} names itself as its parent.`,
        }));
      else if (!byId.has(spanKey(span.trace_id, parent)))
        orphanParents.set(spanKey(span.trace_id, parent), parent);
    }
    for (const [key, parent] of orphanParents) {
      problems.add(() => ({
        code: "missing-parent",
        message: `Parent span id ${parent} is referenced but not present in trace ${key.slice(0, key.indexOf(":"))}; its children remain parented to an unrecorded span.`,
      }));
    }
  }
  // A span whose recorded parent link is unreadable is not a root: it may be a
  // damaged child, so only a span that declares no parent counts as a root.
  const roots = walked.spans
    .filter((span) => span.parent_span_id_state === "absent")
    .map((span) => span.span_id);
  // A captured subtree can be reachable through its recorded root and still not
  // prove the export is complete: an unrecorded ancestor may still exist.
  // Walk every edge once instead of replaying each span's whole ancestor chain,
  // which is quadratic on a deep trace. State 1 means "on the current path".
  const cycles = new Set<OtlpSpan>();
  const state = new Map<string, 1 | 2>();
  for (const start of walked.spans) {
    if (state.has(start.source_pointer)) continue;
    const path: string[] = [];
    const pathSpans: OtlpSpan[] = [];
    let cursor: OtlpSpan | undefined = start;
    while (cursor !== undefined) {
      // Identity is the record, not the trace/span id: duplicate records that
      // disagree about their parents must each be walked, or a cycle spanning
      // two of them would be missed once the first record finished.
      const cursorKey = cursor.source_pointer;
      const seenState = state.get(cursorKey);
      if (seenState === 1) {
        // The cycle is the portion of the path from the revisited record
        // onward; report every member, not only the one that closed it.
        for (const member of pathSpans.slice(path.indexOf(cursorKey)))
          cycles.add(member);
        break;
      }
      if (seenState === 2) break;
      state.set(cursorKey, 1);
      path.push(cursorKey);
      pathSpans.push(cursor);
      const parent = cursor.parent_span_id;
      if (parent === null || parent === "0000000000000000") break;
      if (parent === cursor.span_id) {
        cycles.add(cursor);
        break;
      }
      cursor = byId.get(spanKey(cursor.trace_id, parent));
    }
    for (const visited of path) state.set(visited, 2);
  }
  for (const member of cycles)
    problems.add(() => ({
      code: "cycle",
      pointer: member.source_pointer,
      message: `Span ${member.span_id} in trace ${member.trace_id} participates in a parent cycle; the recorded links are preserved and no ordering is derived from them.`,
    }));
  const diagnostics = problems.retained.map((problem) =>
    diagnostic(problem.code, problem.pointer ?? "", problem.message),
  );
  diagnostics.sort((left, right) =>
    compareUnicodeCodePoints(left.diagnostic_id, right.diagnostic_id),
  );

  return {
    ok: true,
    value: {
      trace_import_id: digestCanonicalValue([
        artifact.sha256,
        walked.spans.map((span) => span.span_id),
      ]).replace(/^/, "otlp_trace_"),
      format: "otlp-json",
      artifact,
      resources: walked.resources,
      scopes: walked.scopes,
      spans: walked.spans,
      orphan_span_ids: [...orphanParents.values()].sort(),
      roots,
      // A file of malformed groups reaches here with no spans at all, so the
      // span allowance cannot bound it; cap the diagnostics and say so.
      diagnostics,
      summary: {
        spans: walked.spans.length,
        roots: roots.length,
        orphans: orphanParents.size,
        error_status: walked.spans.filter(
          (span) => span.status_code === "error",
        ).length,
        with_parent: walked.spans.filter(
          (span) =>
            span.parent_span_id !== null &&
            span.parent_span_id !== "0000000000000000",
        ).length,
        distinct_traces: new Set(walked.spans.map((span) => span.trace_id))
          .size,
        distinct_services: new Set(
          walked.resources
            .map((resource) => resource.service_name)
            .filter((name): name is string => name !== null),
        ).size,
        diagnostics: diagnostics.length,
      },
      inventory_limits: {
        max_spans: budget.maxSpans,
        max_attributes: budget.maxAttributes,
      },
      source_coverage: {
        scope: "single-caller-supplied-export",
        encoding: "otlp-json",
        protobuf_encodings: "not-supported",
        recording_completeness: "unknown",
        live_collector: "not-contacted",
        clock_skew: "not-corrected",
      },
      limitations: [
        ...LIMITATIONS,
        ...(walked.spansTruncated
          ? [
              `The export declares more than ${String(budget.maxSpans)} spans; the inventory stops at the allowance and no completeness claim is made. Parent relationships were not evaluated because skipped spans were not examined.`,
            ]
          : []),
        ...(walked.attributesTruncated
          ? [
              `Some spans carry more attributes than the ${String(budget.maxAttributes)}-attribute per-span allowance; omissions are reported on each affected span.`,
            ]
          : []),
        ...(problems.omitted > 0
          ? [
              `${problems.omitted} diagnostic${problems.omitted === 1 ? " was" : "s were"} omitted after the first ${OTLP_TRACE_MAX_DIAGNOSTICS} findings in processing order.`,
            ]
          : []),
        ...(walked.resourceAttributesTruncated
          ? [
              `Some resources declare more than ${String(budget.maxAttributes)} attributes beyond service.name; omissions are reported on each affected resource.`,
            ]
          : []),
      ],
    },
  };
};
