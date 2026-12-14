import type { kubernetesAuditLogMetadataSchema } from "../formatMetadata/androidAndSystemMetadata.js";
import type { ReadonlySchemaOutput } from "../formatMetadata/primitives.js";
import {
  AuditLogLines,
  auditLogFileSizeLimit,
  malformedAuditLog,
} from "./auditLogLines.js";
import { ok, type Result } from "../result.js";
import { z } from "zod";
import { Budget } from "../budget.js";
import {
  DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS,
  MAX_KUBERNETES_AUDIT_LINE_BYTES,
} from "../artifactReaderLimits.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import { isRecord } from "../../kernel/isRecord.js";
import { detachText } from "../../kernel/detachText.js";
import { ellipsisExcerpt } from "../excerpt.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import {
  KUBERNETES_AUDIT_STAGES,
  kubernetesAuditStageOf,
  type KubernetesAuditStage,
} from "./kubernetesAuditEventProbe.js";
import {
  type KubernetesAuditLineParse,
  parseKubernetesAuditLine,
} from "./kubernetesAuditRecord.js";
import type {
  RegionDecodeFailure,
  RegionDecoder,
} from "../firmware/regionDecoder.js";

/** Whole-log work admission; retained memory is bounded independently. */
export const KUBERNETES_AUDIT_LOG_MAX_FILE_BYTES = 1024 * 1024 * 1024 * 4;
/** Inline events are a sample; totals below cover the whole file. */
export const KUBERNETES_AUDIT_INLINE_EVENT_LIMIT = 32;
/** Inline diagnostics are a sample too. */
export const KUBERNETES_AUDIT_INLINE_DIAGNOSTIC_LIMIT = 16;
/** The first-seen sample bounds keys and optional field text retained. */
export const KUBERNETES_AUDIT_INLINE_VERB_LIMIT = 32;
const MAX_SAMPLE_KEY_UNITS = 128;
const MAX_SAMPLE_FIELD_BYTES = 128 * 1024;

/** Retain one record per distinct stage before retaining repeats. */
export const KUBERNETES_AUDIT_INLINE_STAGE_LIMIT =
  KUBERNETES_AUDIT_STAGES.length;

/** Audit event versions whose fields this reader interprets. */
const AUDIT_VERSIONS: readonly string[] = [
  "audit.k8s.io/v1",
  "audit.k8s.io/v1beta1",
];

type KubernetesAuditLines = ReadonlySchemaOutput<
  typeof kubernetesAuditLogMetadataSchema
>;
export type KubernetesAuditDiagnostic =
  KubernetesAuditLines["malformed_lines"][number];
export type KubernetesAuditEventSummary =
  KubernetesAuditLines["events"][number];
export type KubernetesAuditStageRecord =
  KubernetesAuditEventSummary["stages"][number];

export interface KubernetesAuditInventory {
  readonly metadata: KubernetesAuditLines;
  readonly limitations: readonly string[];
}

const stringOrNull = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const stringArrayOrNull = (value: unknown): readonly string[] | null =>
  Array.isArray(value) &&
  value.every((entry): entry is string => typeof entry === "string")
    ? value
    : null;

/** Charge UTF-16 storage plus an allowance for a string and its reference. */
const retainedTextBytes = (value: string): number => 2 * value.length + 32;

const responseCode = (event: Record<string, unknown>): number | null => {
  const status = isRecord(event.responseStatus)
    ? event.responseStatus.code
    : null;
  return typeof status === "number" && Number.isSafeInteger(status)
    ? status
    : null;
};

const isJsonWhitespace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0d;

/**
 * One leading U+FEFF and the JSON whitespace around a record are padding.
 * Anything else stays in the text so `JSON.parse` rejects it, which is the
 * same rule the recognizer uses before `{`.
 */
const auditRecordText = (line: string): string | undefined => {
  let start = line.charCodeAt(0) === 0xfeff ? 1 : 0;
  let end = line.length;
  while (start < end && isJsonWhitespace(line.charCodeAt(start))) start += 1;
  while (end > start && isJsonWhitespace(line.charCodeAt(end - 1))) end -= 1;
  if (start === end) return undefined;
  return line.slice(start, end);
};

/** How much of an offending line a diagnostic shows. */
const DIAGNOSTIC_EXCERPT_UNITS = 160;
/** An excerpt a diagnostic can show without dumping a whole line. */
const excerptOf = (line: string): string =>
  ellipsisExcerpt(line, DIAGNOSTIC_EXCERPT_UNITS);

const auditTimestamp = z.iso.datetime({ offset: true });
const parseTimestamp = (value: unknown): number | null => {
  const result = auditTimestamp.safeParse(value);
  if (!result.success) return null;
  const parsed = Date.parse(result.data);
  return Number.isFinite(parsed) ? parsed : null;
};

/** `audit.k8s.io/v1`-style versions; a missing one is read as supported. */
const isUnsupportedVersion = (value: unknown): boolean =>
  value !== undefined &&
  (typeof value !== "string" || !AUDIT_VERSIONS.includes(value));

/** Interpreted request fields from the first line of a sampled auditID. */
const summarizeEvent = (
  event: Record<string, unknown> | undefined,
  auditId: string,
  stageRecord: KubernetesAuditStageRecord,
  unsupported: boolean,
  fieldBudget: Budget,
): KubernetesAuditEventSummary => {
  const user = isRecord(event?.user) ? event.user : undefined;
  const object = isRecord(event?.objectRef) ? event.objectRef : undefined;
  let requestFieldsOmitted = false;
  const reserve = (bytes: number): boolean => {
    if (fieldBudget.tryCharge(bytes)) return true;
    requestFieldsOmitted = true;
    return false;
  };
  const text = (value: unknown): string | null => {
    const valid = stringOrNull(value);
    return valid !== null && reserve(retainedTextBytes(valid)) ? valid : null;
  };
  const list = (value: unknown): readonly string[] | null => {
    const valid = stringArrayOrNull(value);
    if (valid === null) return null;
    const bytes = valid.reduce(
      (total, item) => total + retainedTextBytes(item),
      0,
    );
    return reserve(bytes) ? valid.slice() : null;
  };
  return {
    audit_id: auditId,
    request_uri: text(event?.requestURI),
    verb: text(event?.verb),
    username: text(user?.username),
    user_groups: list(user?.groups),
    source_ips: list(event?.sourceIPs),
    user_agent: text(event?.userAgent),
    resource: text(object?.resource),
    namespace: text(object?.namespace),
    object_name: text(object?.name),
    response_code: stageRecord.response_code,
    response_code_line:
      stageRecord.response_code === null ? null : stageRecord.line,
    stages: [stageRecord],
    omitted_stage_lines: 0,
    request_fields_omitted: requestFieldsOmitted,
    depth_limited: false,
    unsupported_version: unsupported,
  };
};

type SampledRequest = {
  summary: KubernetesAuditEventSummary;
  readonly seenStages: Set<KubernetesAuditStage>;
  /** Request strings come from the first stage with a modelled API version. */
  fieldsRecorded: boolean;
};

/** Make room for a first observation before charging its timestamp text. */
const stagesBeforeAppend = (
  stages: readonly KubernetesAuditStageRecord[],
  alreadySeen: boolean,
  fieldBudget: Budget,
): readonly KubernetesAuditStageRecord[] | undefined => {
  if (stages.length < KUBERNETES_AUDIT_INLINE_STAGE_LIMIT) return stages;
  if (alreadySeen) return undefined;
  const lastRepeat = stages.findLastIndex(
    (stage, index) =>
      stages.findIndex((earlier) => earlier.stage === stage.stage) < index,
  );
  const displaced = stages[lastRepeat];
  for (const raw of [
    displaced?.request_received_timestamp_raw,
    displaced?.stage_timestamp_raw,
  ]) {
    if (typeof raw === "string") fieldBudget.refund(retainedTextBytes(raw));
  }
  return stages.filter((_stage, index) => index !== lastRepeat);
};

/**
 * Feed the admitted file one line at a time and join audit events on their
 * `auditID`. Each line remains an event in its own right, so a request whose
 * stages were written out of order is reported rather than reordered.
 */
class KubernetesAuditScanner extends AuditLogLines {
  #recordCount = 0;
  #malformedCount = 0;
  #oversizedLineCount = 0;
  #largestSkippedLineBytes = 0;
  readonly #malformed: KubernetesAuditDiagnostic[] = [];
  /** Insertion order is the first-seen display order. */
  readonly #sample = new Map<string, SampledRequest>();
  readonly #sampleFields = new Budget(MAX_SAMPLE_FIELD_BYTES);
  #unsampledEventLines = 0;
  #unlistedVerbLines = 0;
  readonly #stageCounts = new Map<KubernetesAuditStage, number>();
  readonly #verbCounts = new Map<string, number>();
  #sampleDuplicateStageLines = 0;
  #unsupportedVersionLineCount = 0;
  #depthLimitedLines = 0;

  finish(): Result<KubernetesAuditInventory, RegionDecodeFailure> {
    this.finishPendingLine();
    if (this.lineNumber === 0)
      return malformedAuditLog("file holds no Kubernetes audit records");
    if (this.#recordCount === 0 && this.#oversizedLineCount === 0)
      return malformedAuditLog(
        `${String(this.lineNumber)} line(s) were read but none is a Kubernetes audit event`,
      );
    const sampleWithoutTerminalStage = [...this.#sample.values()].filter(
      ({ seenStages }) =>
        !seenStages.has("ResponseComplete") && !seenStages.has("Panic"),
    ).length;
    const events = [...this.#sample.values()].map(({ summary }) => summary);
    return ok({
      metadata: {
        kind: "kubernetes-audit-log",
        line_count: this.lineNumber,
        event_count: this.#recordCount,
        oversized_line_count: this.#oversizedLineCount,
        line_bytes_limit: this.maxLineBytes,
        malformed_line_count: this.#malformedCount,
        malformed_lines: this.#malformed,
        omitted_malformed_lines: Math.max(
          0,
          this.#malformedCount - this.#malformed.length,
        ),
        sample_missing_terminal_stage_count: sampleWithoutTerminalStage,
        sample_duplicate_stage_line_count: this.#sampleDuplicateStageLines,
        stage_counts: [...this.#stageCounts]
          .sort(([left], [right]) => compareUnicodeCodePoints(left, right))
          .map(([label, count]) => ({ label, count })),
        verb_counts: [...this.#verbCounts]
          .sort(([left], [right]) => compareUnicodeCodePoints(left, right))
          .map(([label, count]) => ({ label, count })),
        unlisted_verb_line_count: this.#unlistedVerbLines,
        events,
        unsampled_event_line_count: this.#unsampledEventLines,
        depth_limited_line_count: this.#depthLimitedLines,
        trailing_bytes: this.trailingBytes,
      },
      limitations: this.#limitations(events, sampleWithoutTerminalStage),
    });
  }

  #limitations(
    events: readonly KubernetesAuditEventSummary[],
    sampleWithoutTerminalStage: number,
  ): string[] {
    const limitations: string[] = [];
    if (this.#oversizedLineCount > 0) {
      const required = this.#largestSkippedLineBytes;
      const recovery =
        required <= MAX_KUBERNETES_AUDIT_LINE_BYTES
          ? `Set artifact_limits.kubernetes_audit_log.line_bytes to at least ${String(required)} to include those lines, or inspect a capture whose records fit.`
          : `At least one record exceeds the ${String(MAX_KUBERNETES_AUDIT_LINE_BYTES)}-byte maximum. Inspect a capture whose records fit.`;
      limitations.push(
        `${String(this.#oversizedLineCount)} line(s) exceeded the ${String(this.maxLineBytes)}-byte line limit and were not parsed or included in event, stage or verb totals. ${recovery}`,
      );
    }
    if (this.#malformedCount > 0)
      limitations.push(
        `${String(this.#malformedCount)} line(s) are not JSON objects, not audit events, or name an unknown stage; their text is not represented`,
      );
    if (this.#unsupportedVersionLineCount > 0)
      limitations.push(
        `${String(this.#unsupportedVersionLineCount)} line(s) declare an audit API version this reader does not model; their auditID and stage are retained, but their request, user, object and response fields are not interpreted`,
      );
    if (sampleWithoutTerminalStage > 0)
      limitations.push(
        `${String(sampleWithoutTerminalStage)} sampled auditID(s) have no recorded ResponseComplete or Panic stage; capture and policy coverage remain unknown`,
      );
    if (this.#sampleDuplicateStageLines > 0)
      limitations.push(
        `${String(this.#sampleDuplicateStageLines)} line(s) repeat a stage for a sampled auditID; a bounded stage window retains the first occurrence of each observed stage`,
      );
    if (this.#unsampledEventLines > 0)
      limitations.push(
        `events are listed for ${String(events.length)} auditID(s); ${String(this.#unsampledEventLines)} further event line(s) contribute to aggregate counts`,
      );
    if (this.#unlistedVerbLines > 0)
      limitations.push(
        `${String(this.#unlistedVerbLines)} line(s) carry verbs outside the bounded verb histogram`,
      );
    if (this.#depthLimitedLines > 0)
      limitations.push(
        `${String(this.#depthLimitedLines)} line(s) contain an ignored value nested deeper than the tokenizer scans; fields after that value on the line were not read`,
      );
    if (events.some((event) => event.request_fields_omitted))
      limitations.push(
        "some sampled request fields exceed the retained field-text budget and are left unknown; their stage and numeric response facts remain available",
      );
    if (
      events.some((event) =>
        event.stages.some((stage) => stage.timestamp_text_omitted),
      )
    )
      limitations.push(
        "some sampled timestamp strings exceeded the text budget. Use the stage source ranges to read the original lines",
      );
    limitations.push(
      "events are inventoried by the declared request, user, object reference and response code: request and response object bodies, annotations, impersonation metadata and audit policy are not interpreted, and the log is not treated as complete or authentic",
    );
    return limitations;
  }

  protected override skipOversizedLine(length: number): void {
    this.#oversizedLineCount += 1;
    this.#largestSkippedLineBytes = Math.max(
      this.#largestSkippedLineBytes,
      length,
    );
  }

  protected override acceptLine(lineBytes: Buffer, offset: number): void {
    const decoded = decodeUtf8PreservingBomOrNull(lineBytes);
    if (decoded === null) {
      this.#diagnose(
        "line is not valid UTF-8, which JSON-lines requires",
        lineBytes.subarray(0, 160).toString("utf8"),
      );
      return;
    }
    const line = auditRecordText(decoded);
    if (line === undefined) return;
    const parsed = parseKubernetesAuditLine(line);
    if (parsed.kind === "nesting") {
      this.#depthLimitedLines += 1;
      return;
    }
    if (parsed.kind !== "event") {
      this.#diagnose("line is not JSON", line);
      return;
    }
    if (parsed.depthLimited) this.#depthLimitedLines += 1;
    const { value } = parsed;
    if (typeof value.auditID !== "string") {
      this.#diagnose(
        "JSON value is not a Kubernetes audit event (no auditID)",
        line,
      );
      return;
    }
    const stage = kubernetesAuditStageOf(value.stage);
    if (stage === null) {
      this.#diagnose("audit event names an unknown stage", line);
      return;
    }
    this.#record(parsed, value.auditID, stage, {
      offset,
      length: lineBytes.length,
    });
  }

  #countVerb(verb: string): void {
    const previous = this.#verbCounts.get(verb);
    if (previous !== undefined) {
      this.#verbCounts.set(verb, previous + 1);
      return;
    }
    if (
      this.#verbCounts.size >= KUBERNETES_AUDIT_INLINE_VERB_LIMIT ||
      verb.length > MAX_SAMPLE_KEY_UNITS
    ) {
      this.#unlistedVerbLines += 1;
      return;
    }
    this.#verbCounts.set(verb, 1);
  }

  #record(
    parsed: Extract<KubernetesAuditLineParse, { kind: "event" }>,
    auditId: string,
    stage: KubernetesAuditStage,
    sourceRange: NonNullable<KubernetesAuditStageRecord["source_range"]>,
  ): void {
    const { value: event, depthLimited, verbOmitted, budgetOmitted } = parsed;
    this.#recordCount += 1;
    const versionUnexamined =
      depthLimited && !Object.hasOwn(event, "apiVersion");
    // A cutoff before apiVersion is not a declared unmodelled version.
    const unsupported = isUnsupportedVersion(event.apiVersion);
    const suppressFields = unsupported || versionUnexamined;
    // An unread version leaves every field, including a dropped verb, out of
    // the histogram. A dropped verb on an interpreted line is unlisted.
    if (unsupported) this.#unsupportedVersionLineCount += 1;
    else if (!suppressFields && verbOmitted) this.#unlistedVerbLines += 1;
    else if (!suppressFields && typeof event.verb === "string")
      this.#countVerb(event.verb);
    this.#stageCounts.set(stage, (this.#stageCounts.get(stage) ?? 0) + 1);
    const sampled = this.#sample.get(auditId);
    if (
      sampled === undefined &&
      (this.#sample.size >= KUBERNETES_AUDIT_INLINE_EVENT_LIMIT ||
        auditId.length > MAX_SAMPLE_KEY_UNITS)
    ) {
      this.#unsampledEventLines += 1;
      return;
    }
    const alreadySeen = sampled?.seenStages.has(stage) ?? false;
    const prefix = stagesBeforeAppend(
      sampled?.summary.stages ?? [],
      alreadySeen,
      this.#sampleFields,
    );
    const keepTimestamps = !suppressFields && prefix !== undefined;
    let timestampOmitted = keepTimestamps && parsed.timestampOmitted;
    const timestampText = (value: unknown): string | null => {
      if (!keepTimestamps || typeof value !== "string") return null;
      if (this.#sampleFields.tryCharge(retainedTextBytes(value))) return value;
      timestampOmitted = true;
      return null;
    };
    const requestText = timestampText(event.requestReceivedTimestamp);
    const stageText = timestampText(event.stageTimestamp);
    const stageRecord: KubernetesAuditStageRecord = {
      stage,
      line: this.lineNumber,
      source_range: sourceRange,
      request_received_timestamp_raw: requestText,
      stage_timestamp_raw: stageText,
      ...(timestampOmitted ? { timestamp_text_omitted: true } : {}),
      request_received_timestamp: suppressFields
        ? null
        : parseTimestamp(event.requestReceivedTimestamp),
      response_code: suppressFields ? null : responseCode(event),
    };
    if (sampled === undefined) {
      this.#sample.set(auditId, {
        summary: summarizeEvent(
          suppressFields ? undefined : event,
          auditId,
          stageRecord,
          unsupported,
          this.#sampleFields,
        ),
        seenStages: new Set([stage]),
        fieldsRecorded: !suppressFields,
      });
      const created = this.#sample.get(auditId);
      if (created !== undefined && (depthLimited || budgetOmitted))
        created.summary = {
          ...created.summary,
          depth_limited: created.summary.depth_limited || depthLimited,
          request_fields_omitted:
            created.summary.request_fields_omitted || budgetOmitted,
        };
      return;
    }

    if (alreadySeen) this.#sampleDuplicateStageLines += 1;
    else sampled.seenStages.add(stage);
    if (!suppressFields && !sampled.fieldsRecorded) {
      const filled = summarizeEvent(
        suppressFields ? undefined : event,
        sampled.summary.audit_id,
        stageRecord,
        false,
        this.#sampleFields,
      );
      sampled.fieldsRecorded = true;
      sampled.summary = {
        ...sampled.summary,
        request_uri: filled.request_uri,
        verb: filled.verb,
        username: filled.username,
        user_groups: filled.user_groups,
        source_ips: filled.source_ips,
        user_agent: filled.user_agent,
        resource: filled.resource,
        namespace: filled.namespace,
        object_name: filled.object_name,
        request_fields_omitted: filled.request_fields_omitted,
      };
    }
    const previous = sampled.summary;
    const stages =
      prefix === undefined ? previous.stages : [...prefix, stageRecord];
    sampled.summary = {
      ...previous,
      response_code: previous.response_code ?? stageRecord.response_code,
      response_code_line:
        previous.response_code_line ??
        (stageRecord.response_code === null ? null : stageRecord.line),
      stages,
      omitted_stage_lines:
        previous.omitted_stage_lines +
        previous.stages.length +
        1 -
        stages.length,
      unsupported_version: previous.unsupported_version || unsupported,
      depth_limited: previous.depth_limited || depthLimited,
      request_fields_omitted: previous.request_fields_omitted || budgetOmitted,
    };
  }

  #diagnose(reason: string, text: string): void {
    this.#malformedCount += 1;
    if (this.#malformed.length < KUBERNETES_AUDIT_INLINE_DIAGNOSTIC_LIMIT)
      this.#malformed.push({
        line: this.lineNumber,
        reason,
        excerpt: detachText(excerptOf(text)),
      });
  }
}

export const createKubernetesAuditLogDecoder = (
  fileBytes: number,
  maxLineBytes = DEFAULT_KUBERNETES_AUDIT_LOG_READER_LIMITS.line_bytes,
): Result<RegionDecoder<KubernetesAuditInventory>, RegionDecodeFailure> =>
  auditLogFileSizeLimit(fileBytes, KUBERNETES_AUDIT_LOG_MAX_FILE_BYTES) ??
  ok(new KubernetesAuditScanner(maxLineBytes));
