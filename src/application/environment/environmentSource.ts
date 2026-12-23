import { z } from "zod";

import {
  isJsonLike,
  mediaTypeEssence,
} from "../../domain/analysisView/recordedMediaType.js";

import {
  analysisViewResultSchema,
  type AnalysisViewResult,
} from "../../domain/analysisView/analysisViewResult.js";
import { scenarioCaptureRecords } from "../../domain/analysisView/scenarioCaptureRecords.js";
import {
  readRecordedResponseBody,
  type RecordedResponseBody,
} from "../../domain/analysisView/recordedResponseBody.js";
import {
  readRecordedRequestLine,
  type RecordedRequestLine,
} from "../../domain/analysisView/webNetworkRouteTemplates.js";
import { retainedBrowserScenarioCaptureSchema } from "../../domain/browserScenarioCapture.js";
import type { BrowserScenarioEvent } from "../../domain/browserScenarioCaptureValues.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  type AnalysisInputIssue,
} from "../../domain/analysisErrorCore.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  safeParseImmutableEvidence,
  unsupportedEvidenceFormatError,
} from "../../domain/evidenceValidation.js";
import { isUnsupportedEvidenceFormat } from "../../domain/evidenceFormat.js";
import { parseExactJson } from "../../domain/exactJsonNumber.js";
import { projectInputIssues } from "../../domain/inputIssueProjection.js";
import { immutableJsonSnapshotMember } from "../../domain/immutableJson.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  safeParseOwnedWebNetworkCapture,
  type WebNetworkCaptureRecord,
} from "../../domain/webNetworkCapture.js";

export const ENVIRONMENT_SERVE_OPERATION = "environment-serve";

export type EnvironmentManifest = Extract<
  AnalysisViewResult,
  { kind: "environment-manifest" }
>;
export type EnvironmentManifestTool = EnvironmentManifest["tools"][number];

export interface RecordedExchange extends RecordedResponseBody {
  readonly ordinal: number;
  readonly path: string;
  readonly query: string | null;
  readonly status: number | null;
  readonly contentType: string | null;
}

export const REPLAY_BODY_LIMIT_BYTES = 256 * 1024;

export type ReplayedBody =
  | { readonly kind: "none" }
  | {
      readonly kind: "base64";
      readonly encoded: string;
      readonly whole: boolean;
    }
  | { readonly kind: "cut"; readonly text: string }
  | { readonly kind: "json"; readonly value: JsonValue }
  | { readonly kind: "text"; readonly text: string };

const decodedBase64Bytes = (encoded: string): number =>
  Math.floor((encoded.length * 3) / 4) -
  (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);

export const replayedBody = (exchange: RecordedExchange): ReplayedBody => {
  const text = exchange.bodyText;
  if (text === null) return { kind: "none" };
  if (exchange.bodyEncoding === "base64")
    return {
      kind: "base64",
      encoded: text,
      whole:
        exchange.bodyCut !== true &&
        decodedBase64Bytes(text) <= REPLAY_BODY_LIMIT_BYTES,
    };
  if (
    exchange.bodyCut === true ||
    text.length > REPLAY_BODY_LIMIT_BYTES ||
    Buffer.byteLength(text, "utf8") > REPLAY_BODY_LIMIT_BYTES
  )
    return { kind: "cut", text };
  const value =
    exchange.contentType !== null &&
    isJsonLike(mediaTypeEssence(exchange.contentType))
      ? parseExactJson(text)
      : undefined;
  return value === undefined ? { kind: "text", text } : { kind: "json", value };
};

export type EnvironmentCaptureKind = "web-network-capture" | "browser-scenario";

export interface EnvironmentSource {
  readonly manifest: EnvironmentManifest;
  readonly manifestEvidenceId: string;
  readonly evidenceId: string;
  readonly captureKind: EnvironmentCaptureKind;
  readonly captureSha256: string | null;
  readonly exchanges: ReadonlyMap<number, RecordedExchange>;
}

export const inputError = (
  operation: string,
  issues: readonly AnalysisInputIssue[],
  userMessage?: string,
): AnalysisInputError =>
  new AnalysisInputError(
    operation,
    userMessage === undefined ? undefined : { userMessage },
    issues,
  );

export const parseEvidenceFile = (
  operation: string,
  role: "manifest" | "evidence" | "state",
  value: unknown,
): Result<Evidence, AnalysisError> => {
  for (const key of ["parameters", "raw_result", "normalized_result"])
    immutableJsonSnapshotMember(value, key);
  const parsed = safeParseImmutableEvidence(value);
  if (parsed.ok) return parsed;
  if (isUnsupportedEvidenceFormat(parsed.error))
    return err(unsupportedEvidenceFormatError(parsed.error));
  return err(
    schemaInputError(
      operation,
      { prefix: [role], cause: parsed.error, value },
      `The ${role} file is not authenticated REA Evidence JSON.`,
    ),
  );
};

const schemaInputError = (
  operation: string,
  failure: {
    readonly prefix: readonly (string | number)[];
    readonly cause: z.ZodError;
    readonly value: unknown;
  },
  userMessage: string,
): AnalysisInputError =>
  new AnalysisInputError(
    operation,
    { userMessage, cause: failure.cause },
    projectInputIssues(failure.cause.issues, failure.value).map((issue) => ({
      ...issue,
      path: [...failure.prefix, ...issue.path],
    })),
  );

export const recordedExchange = (
  record: WebNetworkCaptureRecord,
  line: Extract<RecordedRequestLine, { readonly kind: "line" }>,
): RecordedExchange => {
  const body = readRecordedResponseBody(record, REPLAY_BODY_LIMIT_BYTES);
  return {
    ordinal: record.ordinal,
    path: line.path,
    query: line.query === undefined || line.query === "" ? null : line.query,
    status: line.status,
    contentType: line.rawMime === "" ? null : line.rawMime,
    bodyText: body.bodyText,
    ...(body.bodyEncoding === undefined
      ? {}
      : { bodyEncoding: body.bodyEncoding }),
    ...(body.bodyCut === true ? { bodyCut: true } : {}),
  };
};

export const parseViewEvidence = <Kind extends AnalysisViewResult["kind"]>(
  operation: string,
  role: "manifest" | "state",
  value: unknown,
  kind: Kind,
): Result<
  {
    readonly view: Extract<AnalysisViewResult, { kind: Kind }>;
    readonly evidenceId: string;
  },
  AnalysisError
> => {
  const evidence = parseEvidenceFile(operation, role, value);
  if (!evidence.ok) return evidence;
  const message = `The ${role} file is not ${kind} view Evidence.`;
  if (evidence.value.operation !== "inspect_analysis_view")
    return err(
      inputError(
        operation,
        [
          {
            path: [role, "operation"],
            reason: "invalid_value",
            expected: "inspect_analysis_view",
            message: `The ${role} file must be inspect_analysis_view Evidence of kind ${kind}.`,
          },
        ],
        message,
      ),
    );
  const normalized = immutableJsonSnapshotMember(
    evidence.value,
    "normalized_result",
  );
  if (immutableJsonSnapshotMember(normalized, "kind") !== kind)
    return err(
      inputError(
        operation,
        [
          {
            path: [role, "normalized_result", "kind"],
            reason: "invalid_value",
            expected: kind,
            message: `The ${role} file must be inspect_analysis_view Evidence of kind ${kind}.`,
          },
        ],
        message,
      ),
    );
  const view = analysisViewResultSchema.safeParse(normalized);
  if (!view.success)
    return err(
      schemaInputError(
        operation,
        {
          prefix: [role, "normalized_result"],
          cause: view.error,
          value: normalized,
        },
        message,
      ),
    );
  return ok({
    view: view.data as Extract<AnalysisViewResult, { kind: Kind }>,
    evidenceId: evidence.value.evidence_id,
  });
};

interface CaptureFacts {
  readonly records: readonly WebNetworkCaptureRecord[];
  readonly captureKind: EnvironmentCaptureKind;
  readonly captureSha256: string | null;
  readonly responseBodies: boolean;
  readonly requestBodies: boolean;
  readonly scenarioEvents: readonly BrowserScenarioEvent[] | null;
}

export interface ParsedEnvironmentCapture extends CaptureFacts {
  readonly evidenceId: string;
}

const CAPTURE_PAYLOAD_PATH = ["evidence", "normalized_result"] as const;

const parseScenarioCapture = (
  operation: string,
  normalized: unknown,
  parameters: unknown,
  purpose: "manifest" | "replay",
): Result<CaptureFacts, AnalysisError> => {
  const scenario = retainedBrowserScenarioCaptureSchema.safeParse(normalized);
  if (!scenario.success)
    return err(
      schemaInputError(
        operation,
        {
          prefix: CAPTURE_PAYLOAD_PATH,
          cause: scenario.error,
          value: normalized,
        },
        "The evidence file is not a complete browser scenario capture.",
      ),
    );
  const definition = z
    .object({ scenario_sha256: z.string() })
    .safeParse(parameters);
  return ok({
    records: scenarioCaptureRecords(scenario.data, purpose).records,
    captureKind: "browser-scenario",
    captureSha256: definition.success ? definition.data.scenario_sha256 : null,
    responseBodies: scenario.data.scenario.network_content.response_body,
    requestBodies: scenario.data.scenario.network_content.request_body,
    scenarioEvents: scenario.data.events.items,
  });
};

const parseHarCapture = (
  operation: string,
  normalized: unknown,
): Result<CaptureFacts, AnalysisError> => {
  const records = immutableJsonSnapshotMember(normalized, "records");
  if (Array.isArray(records))
    for (let index = 0; index < records.length; index += 1) {
      const record = immutableJsonSnapshotMember(records, String(index));
      immutableJsonSnapshotMember(record, "reported");
    }
  const capture = safeParseOwnedWebNetworkCapture(normalized);
  if (!capture.success)
    return err(
      schemaInputError(
        operation,
        {
          prefix: CAPTURE_PAYLOAD_PATH,
          cause: capture.error,
          value: normalized,
        },
        "The evidence file is not a complete web network capture.",
      ),
    );
  if (capture.data.format !== "har")
    return err(
      inputError(
        operation,
        [
          {
            path: [...CAPTURE_PAYLOAD_PATH, "format"],
            reason: "invalid_value",
            expected: "har",
            message: `Agent environments replay HAR captures; this capture's format is ${capture.data.format}.`,
          },
        ],
        "The evidence file is not a HAR capture.",
      ),
    );
  return ok({
    records: capture.data.records,
    captureKind: "web-network-capture",
    captureSha256: capture.data.artifact.sha256,
    responseBodies: true,
    requestBodies: true,
    scenarioEvents: null,
  });
};

export const parseCaptureEvidence = (
  operation: string,
  value: unknown,
  purpose: "manifest" | "replay" = "replay",
): Result<ParsedEnvironmentCapture, AnalysisError> => {
  const evidence = parseEvidenceFile(operation, "evidence", value);
  if (!evidence.ok) return evidence;
  const normalized = immutableJsonSnapshotMember(
    evidence.value,
    "normalized_result",
  );
  const capture =
    evidence.value.operation === "capture_browser_scenario"
      ? parseScenarioCapture(
          operation,
          normalized,
          evidence.value.parameters,
          purpose,
        )
      : evidence.value.operation === "inspect_web_network_capture"
        ? parseHarCapture(operation, normalized)
        : err(
            inputError(
              operation,
              [
                {
                  path: ["evidence", "operation"],
                  reason: "invalid_value",
                  expected:
                    "inspect_web_network_capture or capture_browser_scenario",
                  message:
                    "The evidence file must be inspect_web_network_capture or capture_browser_scenario Evidence.",
                },
              ],
              "The evidence file is not web network capture or browser scenario Evidence.",
            ),
          );
  return capture.ok
    ? ok({ ...capture.value, evidenceId: evidence.value.evidence_id })
    : capture;
};

const indexExchanges = (
  manifest: EnvironmentManifest,
  records: readonly WebNetworkCaptureRecord[],
): ReadonlyMap<number, RecordedExchange> => {
  const byOrdinal = new Map(records.map((record) => [record.ordinal, record]));
  const exchanges = new Map<number, RecordedExchange>();
  for (const tool of manifest.tools)
    for (const ordinal of tool.record_ordinals) {
      if (exchanges.has(ordinal)) continue;
      const record = byOrdinal.get(ordinal);
      if (record === undefined) continue;
      const line = readRecordedRequestLine(record.reported, true, () => true);
      if (line?.kind === "line")
        exchanges.set(ordinal, recordedExchange(record, line));
    }
  return exchanges;
};

export const loadEnvironmentSource = (
  manifestValue: unknown,
  evidenceValue: unknown,
  operation: string = ENVIRONMENT_SERVE_OPERATION,
): Result<EnvironmentSource, AnalysisError> => {
  const manifest = parseViewEvidence(
    operation,
    "manifest",
    manifestValue,
    "environment-manifest",
  );
  if (!manifest.ok) return manifest;
  const capture = parseCaptureEvidence(operation, evidenceValue);
  if (!capture.ok) return capture;
  return composeEnvironmentSource(manifest.value, capture.value, operation);
};

export const composeEnvironmentSource = (
  manifest: {
    readonly view: EnvironmentManifest;
    readonly evidenceId: string;
  },
  capture: ParsedEnvironmentCapture,
  operation: string = ENVIRONMENT_SERVE_OPERATION,
): Result<EnvironmentSource, AnalysisError> => {
  const parentId = manifest.view.parent_evidence_id;
  if (parentId !== capture.evidenceId)
    return err(
      inputError(
        operation,
        [
          {
            path: ["evidence", "evidence_id"],
            reason: "invalid_value",
            expected: parentId,
            message: `The manifest cites parent Evidence ${parentId}; the evidence file is ${capture.evidenceId}.`,
          },
        ],
        "The manifest was projected from a different capture than the supplied evidence file.",
      ),
    );
  return ok({
    manifest: manifest.view,
    manifestEvidenceId: manifest.evidenceId,
    evidenceId: capture.evidenceId,
    captureKind: capture.captureKind,
    captureSha256: capture.captureSha256,
    exchanges: indexExchanges(manifest.view, capture.records),
  });
};
