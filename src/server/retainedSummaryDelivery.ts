import type { EvidenceWriter } from "../application/investigation/InvestigationRecordPort.js";
import type { EvidenceLookup } from "../application/EvidenceInputResolver.js";
import { summarizeRetainedAnalysis } from "../application/analysisView/AnalysisViewService.js";
import { requireAnalysisViewRetention } from "../application/analysisView/AnalysisViewRetention.js";
import type { Evidence } from "../domain/evidence.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { ok } from "../domain/result.js";

type Parameters = Readonly<Record<string, JsonValue>>;

export const RETAINED_SUMMARY_VIEW_TOOL = "inspect_analysis_view";

export const retainedSummaryDelivery = (
  operation: string,
  options: {
    readonly recordEvidence: EvidenceWriter["recordEvidence"] | undefined;
    readonly evidenceById?: EvidenceLookup | undefined;
  },
) => {
  const retention = {
    recordEvidence: options.recordEvidence,
    evidenceById: options.evidenceById,
  };
  return {
    preflight: (parameters: Parameters) =>
      parameters.detail === "summary"
        ? requireAnalysisViewRetention(operation, retention)
        : ok(null),
    projectEvidence: (parameters: Parameters, evidence: Evidence) =>
      parameters.detail === "summary"
        ? summarizeRetainedAnalysis(evidence, retention)
        : ok(evidence),
  };
};

export const withoutDeliveryDetail = (parameters: Parameters): Parameters => {
  const { detail: _detail, ...selected } = parameters;
  return selected;
};
