import type { EvidenceWriter } from "./InvestigationRecordPort.js";
import type { Evidence } from "../../domain/evidence.js";
import { preserveCompletedSourceEvidence } from "./sourcePublicationRecovery.js";
import { err, ok, type Result } from "../../domain/result.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisCapabilityUnavailableError } from "../../domain/analysisErrorCore.js";

export type AnalysisResultWithSources<Value, Failure = AnalysisError> = Result<
  Value,
  Failure
> & {
  readonly sourceEvidence?: readonly Evidence[];
  readonly completedEvidence?: Evidence;
};

export const withEvidenceSources = <
  Outcome extends Result<unknown, AnalysisError>,
>(
  result: Outcome,
  sources: readonly Evidence[],
): Outcome & { readonly sourceEvidence?: readonly Evidence[] } =>
  sources.length === 0 ? result : { ...result, sourceEvidence: sources };

export const retainAnalysisResultSources = <Value>(
  operation: string,
  recordEvidence: EvidenceWriter["recordEvidence"] | undefined,
  result: AnalysisResultWithSources<Value>,
  options: {
    readonly sourceOwner?: "caller";
    readonly evidenceForAnalysis?:
      | ((id: string) => Evidence | undefined)
      | undefined;
  } = {},
): Result<Value, AnalysisError> => {
  const sources = result.sourceEvidence ?? [];
  const retained =
    sources.length > 0 &&
    recordEvidence === undefined &&
    options.sourceOwner !== "caller"
      ? err(
          new AnalysisCapabilityUnavailableError(
            "rea",
            operation,
            "Provider source Evidence requires an explicit retention owner.",
            {
              userMessage:
                "Use an analysis session that retains provider source Evidence, or supply an Evidence recorder when registering this adapter.",
            },
          ),
        )
      : recordEvidenceSources(recordEvidence, sources);
  const { completedEvidence } = result;
  if (retained.ok) {
    if (!result.ok && completedEvidence !== undefined)
      result.error.retainPartialObservation(completedEvidence);
    return result;
  }
  if (result.ok) return retained;
  result.error.retainSecondaryFailure(retained.error);
  if (completedEvidence !== undefined)
    preserveCompletedSourceEvidence(
      result.error,
      completedEvidence,
      options.evidenceForAnalysis,
    );
  return result;
};

export const recordEvidenceSources = (
  recordEvidence: EvidenceWriter["recordEvidence"] | undefined,
  sources: readonly Evidence[],
  completed?: {
    readonly evidence: Evidence;
    readonly evidenceForAnalysis?: (id: string) => Evidence | undefined;
  },
): Result<null, AnalysisError> => {
  for (const source of sources) {
    const recorded = recordEvidence?.(source);
    if (recorded !== undefined && !recorded.ok) {
      if (completed !== undefined)
        preserveCompletedSourceEvidence(
          recorded.error,
          completed.evidence,
          completed.evidenceForAnalysis,
        );
      return recorded;
    }
  }
  return ok(null);
};
