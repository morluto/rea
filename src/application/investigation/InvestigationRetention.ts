import { getHeapStatistics } from "node:v8";

import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import { EvidenceIntegrityError } from "../../domain/evidenceErrors.js";
import { jsonValueValidationIssue } from "../../domain/jsonValue.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  estimateJsonStorage,
  requireAuthenticationHeadroom,
} from "../JsonAuthenticationHeadroom.js";

export interface InvestigationRetentionPolicy {
  readonly maximumRepresentationBytes?: number;
  readonly availableAuthenticationBytes?: () => number;
}

export type RecoveryAdmission = (
  input: unknown,
  operation: string,
  additional: {
    readonly valueBytes: number;
    readonly serializedUtf16Bytes: number;
  },
) => Result<void, AnalysisError>;

export const investigationMaximumRepresentationBytes = (
  policy: InvestigationRetentionPolicy,
): number => {
  const maximum =
    policy.maximumRepresentationBytes ??
    Math.floor(getHeapStatistics().total_available_size / 4);
  if (!Number.isSafeInteger(maximum) || maximum < 0)
    throw new RangeError(
      "Investigation representation allowance must be a nonnegative safe integer",
    );
  return maximum;
};

export const admitInvestigationAuthentication = (
  input: unknown,
  operation: string,
  policy: InvestigationRetentionPolicy,
  additional?: {
    readonly valueBytes: number;
    readonly serializedUtf16Bytes: number;
  },
): Result<void, AnalysisError> => {
  const issue = jsonValueValidationIssue(input);
  if (issue !== undefined)
    return err(
      new EvidenceIntegrityError("Investigation input is not ordinary JSON", {
        userMessage: issue,
      }),
    );
  return requireAuthenticationHeadroom(input, {
    operation,
    path: "investigation",
    description:
      "Insufficient live heap headroom to authenticate investigation records",
    ...(additional === undefined ? {} : { additional }),
    ...(policy.availableAuthenticationBytes === undefined
      ? {}
      : { availableBytes: policy.availableAuthenticationBytes() }),
  });
};

export const investigationValueBytes = (
  input: unknown,
  remainingBytes: number,
): number =>
  estimateJsonStorage(input, {
    maximumValueBytes: Math.max(0, remainingBytes),
    includeSerialized: false,
  }).valueBytes;

const INVESTIGATION_RETENTION_RECOVERY =
  "Export the retained Evidence with export_evidence_bundle, then call reset_investigation, which discards every retained record of this investigation. The allowance (maximum_representation_bytes) is one quarter of the V8 heap that the REA process had available when its session started; reset_investigation keeps it. Only a larger process heap at the next REA start raises it, for example NODE_OPTIONS=--max-old-space-size=8192. Analysis settings, including delivery.cli_retained_evidence_bytes, do not change it. binary_session reports retained_representation_bytes and maximum_representation_bytes. Retention never evicts existing Evidence or Unknown history.";

const INVESTIGATION_RETENTION_INVOCATION_RECOVERY =
  "This REA invocation retains the records it produces in memory up to an allowance (maximum_representation_bytes) of one quarter of the V8 heap that the process had available when it started. Analysis settings, including delivery.cli_retained_evidence_bytes, do not change it. Request a smaller result, or start the next REA invocation with a larger process heap, for example NODE_OPTIONS=--max-old-space-size=8192. Retention never evicts existing Evidence or Unknown history.";

const OVERSIZED_RECORD_RECOVERY =
  "This one record (requested_delta_bytes) is larger than the whole allowance (maximum_representation_bytes), so the same call cannot succeed in this REA process, and export_evidence_bundle with reset_investigation cannot make room for it. Request a smaller result, for example semantic_analysis structure-only or fewer source_paths per analyze_javascript_application call, or restart REA with a larger process heap, for example NODE_OPTIONS=--max-old-space-size=8192; the allowance is one quarter of the V8 heap available when the session started.";

const OVERSIZED_RECORD_INVOCATION_RECOVERY =
  "This one record (requested_delta_bytes) is larger than the whole allowance (maximum_representation_bytes), so the same command cannot succeed with this process heap. Request a smaller result, for example --semantic-analysis structure-only or fewer --source-path values per JavaScript application analysis, or start the next REA invocation with a larger process heap, for example NODE_OPTIONS=--max-old-space-size=8192; the allowance is one quarter of the V8 heap available when the invocation started.";

export const admitInvestigationRetention = (
  operation: string,
  retainedBytes: number,
  deltaBytes: number,
  maximumBytes: number,
): Result<void, AnalysisError> =>
  retainedBytes + deltaBytes <= maximumBytes
    ? ok(undefined)
    : err(
        new AnalysisResourceConstraintError(
          operation,
          "capacity",
          "The investigation's retained representation allowance is exhausted.",
          {
            retained_representation_bytes: retainedBytes,
            requested_delta_bytes: deltaBytes,
            maximum_representation_bytes: maximumBytes,
          },
          deltaBytes > maximumBytes
            ? {
                measuredExhaustion: true,
                retryable: false,
                remediationAction: OVERSIZED_RECORD_INVOCATION_RECOVERY,
                continuingCallerGuidance: {
                  remediationAction: OVERSIZED_RECORD_RECOVERY,
                },
              }
            : {
                measuredExhaustion: true,
                remediationAction: INVESTIGATION_RETENTION_INVOCATION_RECOVERY,
                continuingCallerGuidance: {
                  remediationAction: INVESTIGATION_RETENTION_RECOVERY,
                },
              },
        ),
      );
