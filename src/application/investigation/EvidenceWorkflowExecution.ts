import type { Evidence } from "../../domain/evidence.js";

export interface EvidenceWorkflowExecution {
  readonly evidence: Evidence;
  readonly sources: readonly Evidence[];
}
