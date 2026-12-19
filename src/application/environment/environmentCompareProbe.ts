import { z } from "zod";

import { readRecordedRequestBody } from "../../domain/analysisView/recordedExchangeBody.js";
import {
  isJsonLike,
  mediaTypeEssence,
} from "../../domain/analysisView/recordedMediaType.js";
import {
  countOriginRecord,
  primaryOrigin,
  type OriginStats,
} from "../../domain/analysisView/environmentManifestOrigin.js";
import {
  readRecordedRequestLine,
  type RecordedRequestLine,
  type RequestLineExclusion,
} from "../../domain/analysisView/webNetworkRouteTemplates.js";
import { parseExactJson } from "../../domain/exactJsonNumber.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import {
  compareOffsetDateTimeInstants,
  readRecordedStart,
  type OffsetDateTimeInstant,
} from "../../domain/offsetDateTime.js";
import type { WebNetworkCaptureRecord } from "../../domain/webNetworkCapture.js";
import type { Answer } from "./environmentCompareDiff.js";
import type { ProbeRequest } from "./environmentCompareMatch.js";
import {
  recordedExchange,
  replayedBody,
  type ReplayedBody,
} from "./environmentSource.js";

export interface UnobservedRecord {
  readonly ordinal: number;
  readonly reason: RequestLineExclusion | "other-origin" | "no-response";
}

export interface ProbeStep {
  readonly ordinal: number;
  readonly request: ProbeRequest;
  readonly live?: Answer;
}

const BODYLESS_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

const startedSchema = z.object({ startedDateTime: z.string() });

const startedInstant = (
  record: WebNetworkCaptureRecord,
): OffsetDateTimeInstant | undefined => {
  const started = startedSchema.safeParse(record.reported);
  if (!started.success) return undefined;
  return readRecordedStart(started.data.startedDateTime)?.instant;
};

export const requestBody = (
  record: WebNetworkCaptureRecord,
): JsonValue | undefined => {
  const facts = readRecordedRequestBody(record.reported);
  if (facts.kind !== "request" || facts.postData.kind !== "object")
    return undefined;
  const { mimeType, text } = facts.postData;
  if (mimeType === undefined || text === undefined) return undefined;
  const value = isJsonLike(mediaTypeEssence(mimeType))
    ? parseExactJson(text)
    : undefined;
  return value === undefined ? text : value;
};

const liveAnswer = (
  method: string,
  status: number,
  body: ReplayedBody,
): Answer => {
  if (body.kind === "none")
    return method === "HEAD" || BODYLESS_STATUSES.has(status)
      ? { status, body }
      : { status, body, unobserved: true };
  if (body.kind === "text" && body.text === "")
    return { status, body: { kind: "none" } };
  return { status, body };
};

const probeOrigin = (
  lines: ReadonlyMap<number, RecordedRequestLine | null>,
): string | null => {
  const origins = new Map<string, OriginStats>();
  for (const line of lines.values()) {
    if (line?.kind !== "line") continue;
    countOriginRecord(
      origins,
      line.origin,
      isJsonLike(mediaTypeEssence(line.rawMime)),
    );
  }
  return primaryOrigin(origins);
};

export const probeRequests = (
  records: readonly WebNetworkCaptureRecord[],
): { steps: ProbeStep[]; unobserved: UnobservedRecord[] } => {
  const steps: ProbeStep[] = [];
  const unobserved: UnobservedRecord[] = [];
  const starts = new Map(
    records.map((record) => [record.ordinal, startedInstant(record)]),
  );
  const timed = [...starts.values()].every((instant) => instant !== undefined);
  const ordered = [...records].sort(
    (left, right) =>
      (timed
        ? compareOffsetDateTimeInstants(
            starts.get(left.ordinal)!,
            starts.get(right.ordinal)!,
          )
        : 0) || left.ordinal - right.ordinal,
  );
  const lines = new Map(
    records.map((record) => [
      record.ordinal,
      readRecordedRequestLine(record.reported, true, () => true),
    ]),
  );
  const origin = probeOrigin(lines);
  for (const record of ordered) {
    const line = lines.get(record.ordinal);
    const { ordinal } = record;
    if (line?.kind === "line" && line.origin !== origin)
      unobserved.push({ ordinal, reason: "other-origin" });
    else if (line?.kind !== "line")
      unobserved.push({
        ordinal,
        reason: line?.kind === "excluded" ? line.reason : "request-unavailable",
      });
    else {
      const exchange = recordedExchange(record, line);
      const request = {
        method: line.method,
        path: exchange.path,
        query: exchange.query,
        body: requestBody(record),
      };
      if (exchange.status === null) {
        unobserved.push({ ordinal, reason: "no-response" });
        steps.push({ ordinal, request });
      } else
        steps.push({
          ordinal,
          request,
          live: liveAnswer(
            line.method,
            exchange.status,
            replayedBody(exchange),
          ),
        });
    }
  }
  return { steps, unobserved };
};
