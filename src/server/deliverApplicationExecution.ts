import { setImmediate } from "node:timers/promises";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { inspectAnalysisViewValidatedInterruptibly } from "../application/analysisView/AnalysisViewService.js";
import type { EvidenceLookup } from "../application/EvidenceInputResolver.js";
import type {
  EvidenceUnknownWriter,
  EvidenceWriter,
} from "../application/investigation/InvestigationRecordPort.js";
import type { InvestigationWorkflowExecution } from "../application/investigation/InvestigationWorkflows.js";
import { recordEvidenceSources } from "../application/investigation/recordEvidenceSources.js";
import type { ToolContract } from "../contracts/toolContractTypes.js";
import { cancelledBy, isAborted } from "../domain/analysisErrorCore.js";
import type { AnalysisViewRequest } from "../domain/analysisView/analysisViewRequest.js";
import { ownedJsonValueSchema } from "../domain/jsonValue.js";
import type { Evidence } from "../domain/evidence.js";
import { ok } from "../domain/result.js";
import type { ToolResultDelivery } from "./ToolResultDelivery.js";

export interface ApplicationExecutionRecords {
  readonly evidenceById?: EvidenceLookup | undefined;
  readonly recordEvidence?: EvidenceWriter["recordEvidence"] | undefined;
  readonly recordEvidenceWithUnknown?:
    | EvidenceUnknownWriter["recordEvidenceWithUnknown"]
    | undefined;
}

export const deliverApplicationExecution = async (
  delivery: ToolResultDelivery,
  records: ApplicationExecutionRecords,
  contract: ToolContract,
  execution:
    | InvestigationWorkflowExecution
    | { readonly retainedEvidence: Evidence },
  view: AnalysisViewRequest | undefined,
  signal: AbortSignal,
): Promise<CallToolResult> => {
  const retained = "retainedEvidence" in execution;
  const parent = retained ? execution.retainedEvidence : execution.evidence;
  const cancelled = () =>
    delivery.toErrorToolResult(
      cancelledBy(
        contract.name,
        signal,
        retained
          ? {
              partialObservation: {
                kind: "retained-evidence",
                evidence_id: parent.evidence_id,
              },
            }
          : {},
      ),
      contract.returnsTargetContent,
    );
  if (view !== undefined && !isAborted(signal)) await setImmediate();
  if (isAborted(signal)) return cancelled();
  const selected =
    view === undefined
      ? ok(parent)
      : await inspectAnalysisViewValidatedInterruptibly(
          {
            source: {
              kind: "retained-evidence",
              evidence_id: parent.evidence_id,
            },
            view,
          },
          (id) =>
            id === parent.evidence_id ? parent : records.evidenceById?.(id),
          { agentBudgetSeed: delivery.agentBudgetSeed, signal },
        );
  await setImmediate();
  if (isAborted(signal)) return cancelled();
  if (!selected.ok) return delivery.toCallToolResult(selected, contract);
  if (!retained) {
    const sources = recordEvidenceSources(
      records.recordEvidence,
      execution.sources,
      { evidence: selected.value },
    );
    if (!sources.ok) return delivery.toCallToolResult(sources, contract);
  }
  const saved = retained
    ? undefined
    : execution.unknown === undefined
      ? records.recordEvidence?.(parent)
      : records.recordEvidenceWithUnknown?.(parent, execution.unknown);
  if (view === undefined)
    return delivery.toSummarizableEvidenceToolResult(
      parent,
      contract,
      saved,
      undefined,
      records.recordEvidence,
    );
  if (saved !== undefined && !saved.ok)
    return delivery.toCallToolResult(saved, contract);
  return delivery.toSelectedViewToolResult(
    selected.value,
    {
      parent,
      parentRetained: retained || saved?.ok === true,
      request: ownedJsonValueSchema.parse(view),
    },
    contract,
    records.recordEvidence?.(selected.value),
  );
};
