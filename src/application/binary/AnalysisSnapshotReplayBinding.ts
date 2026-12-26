import type { Evidence } from "../../domain/evidence.js";
import { createInvestigationEvidenceClosureChecker } from "../investigation/InvestigationEvidence.js";

export interface SnapshotReplayBinding {
  readonly evidenceId: string;
  readonly sourceEvidence?: readonly Evidence[];
}

export const snapshotReplayBinding = (
  evidence: Evidence,
  lookup: (id: string) => Evidence | undefined,
  checkClosure = createInvestigationEvidenceClosureChecker({
    evidenceForAnalysis: lookup,
  }),
): SnapshotReplayBinding | null => {
  if (!checkClosure(evidence.evidence_links)) return null;
  const sources: Evidence[] = [];
  for (const id of evidence.evidence_links) {
    const source = lookup(id);
    if (source === undefined) return null;
    sources.push(source);
  }
  sources.push(evidence);
  return {
    evidenceId: evidence.evidence_id,
    sourceEvidence: Object.freeze(sources),
  };
};
