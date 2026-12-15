import type {
  ReconstructionObligation,
  ReconstructionObligationManifest,
} from "../domain/reconstructionObligationLedgerSchemas.js";
import { uniqueSorted } from "../domain/canonicalOrdering.js";
import {
  reconstructionObligationBindingEvidenceIds,
  reconstructionObligationEvidenceIds,
} from "../domain/reconstructionObligationLedgerIntegrity.js";

export const obligationLedgerEvidenceLinks = (
  obligations: readonly ReconstructionObligation[],
  manifest: ReconstructionObligationManifest,
): string[] =>
  uniqueSorted([
    ...reconstructionObligationEvidenceIds(obligations),
    ...manifest.bindings.flatMap(reconstructionObligationBindingEvidenceIds),
    ...manifest.contradictions.flatMap(({ evidence_ids }) => evidence_ids),
  ]);
