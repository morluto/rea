import type { AnalysisProfileCommitment } from "../../domain/analysisProfile.js";
import type {
  AnalysisProviderCandidateStatus,
  AnalysisProviderSelection,
} from "./AnalysisProviderRegistry.js";
import type { AnalysisProviderCandidateEvaluation } from "./AnalysisProviderEvaluation.js";

export type ProviderSelectionState = "bound" | "unbound" | "selection_required";

export type ProviderCandidateEligibility =
  | "eligible"
  | "ineligible"
  | "unevaluated";

export type EligibleAnalysisProviderEvaluation =
  AnalysisProviderCandidateEvaluation & {
    readonly profile: AnalysisProfileCommitment;
  };

export interface AutoProviderSelectionDecision {
  readonly state: ProviderSelectionState;
  readonly eligible: readonly EligibleAnalysisProviderEvaluation[];
}

export const decideAutoProviderSelection = (
  evaluations: readonly AnalysisProviderCandidateEvaluation[],
): AutoProviderSelectionDecision => {
  const eligible = evaluations.filter(isEligible);
  return {
    state:
      eligible.length === 0
        ? "unbound"
        : eligible.length === 1
          ? "bound"
          : "selection_required",
    eligible,
  };
};

const isEligible = (
  evaluation: AnalysisProviderCandidateEvaluation,
): evaluation is EligibleAnalysisProviderEvaluation =>
  evaluation.profile !== undefined;

export const pendingProviderCandidates = (
  selection: AnalysisProviderSelection | undefined,
): readonly AnalysisProviderCandidateStatus[] =>
  selection?.selectionState === "selection_required"
    ? selection.candidates.filter(
        ({ eligibility }) => eligibility === "eligible",
      )
    : [];
