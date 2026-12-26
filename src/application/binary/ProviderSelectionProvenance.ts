import type { ProviderSelectionProvenance } from "../../domain/evidence.js";
import type {
  AnalysisProviderCandidateStatus,
  AnalysisProviderSelectionSource,
} from "./AnalysisProviderRegistry.js";
import type { SessionProviderRoute } from "./SessionProviderRouter.js";

export const providerSelectionProvenance = (
  selectionSource: AnalysisProviderSelectionSource,
  candidates: readonly AnalysisProviderCandidateStatus[],
): ProviderSelectionProvenance => ({
  selection_source: selectionSource,
  candidates: candidates.map((candidate) => ({
    provider: {
      id: candidate.provider.id,
      name: candidate.provider.name,
      version: candidate.provider.version,
    },
    selected: candidate.selected,
    availability: candidate.availability.status,
    target_support: candidate.targetSupport.status,
    rejection_codes: [...new Set(candidate.rejections.map(({ code }) => code))],
  })),
});

export const selectionProvenanceForRoute = (
  route: SessionProviderRoute,
): ProviderSelectionProvenance | undefined => {
  const binding = route.binding;
  if (binding === null) return undefined;
  return providerSelectionProvenance(
    binding.selectionSource,
    route.selection?.candidates ?? [],
  );
};
