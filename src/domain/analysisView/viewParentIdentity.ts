import type { AnalysisViewParent } from "./analysisViewParent.js";

/** Project the retained Evidence identity in the view's envelope. */
export const viewParentIdentity = <Operation extends string>(
  parent: Pick<AnalysisViewParent, "evidenceId">,
  operation: Operation,
) => ({
  parent_evidence_id: parent.evidenceId,
  parent_operation: operation,
  parent_digest: parent.evidenceId.slice(3),
});
