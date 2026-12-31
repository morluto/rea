import type {
  ProviderRejectionOrigin,
  ProviderSelectionRejection,
} from "../../domain/providerSelectionError.js";
import type { AnalysisProviderCandidateStatus } from "./AnalysisProviderRegistry.js";

type RejectionObservation =
  | Extract<
      AnalysisProviderCandidateStatus["availability"],
      { status: "unavailable" }
    >
  | Extract<
      AnalysisProviderCandidateStatus["targetSupport"],
      { status: "unsupported" }
    >;

export const withCandidateRejections = (
  status: AnalysisProviderCandidateStatus,
): AnalysisProviderCandidateStatus => ({
  ...status,
  rejections: candidateRejections(status),
});

const candidateRejections = (
  candidate: Pick<
    AnalysisProviderCandidateStatus,
    "provider" | "availability" | "targetSupport"
  >,
): readonly ProviderSelectionRejection[] => {
  const rejections: ProviderSelectionRejection[] = [];
  if (candidate.availability.status === "unavailable")
    rejections.push(
      selectedRejection(candidate, "availability", candidate.availability),
    );
  if (candidate.targetSupport.status === "unsupported")
    rejections.push(
      selectedRejection(candidate, "target", candidate.targetSupport),
    );
  return rejections;
};

const selectedRejection = (
  candidate: Pick<AnalysisProviderCandidateStatus, "provider">,
  origin: ProviderRejectionOrigin,
  rejection: RejectionObservation,
): ProviderSelectionRejection => ({
  providerId: candidate.provider.id,
  origin,
  code: rejection.code,
  reason: rejection.reason,
  ...("remediation" in rejection && rejection.remediation !== undefined
    ? { remediation: rejection.remediation }
    : {}),
  diagnostics: rejection.diagnostics,
});
