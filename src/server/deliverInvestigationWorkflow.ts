import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import {
  recordEvidenceSources,
  retainAnalysisResultSources,
  type AnalysisResultWithSources,
} from "../application/investigation/recordEvidenceSources.js";
import type { InvestigationWorkflowExecution } from "../application/investigation/InvestigationWorkflows.js";
import type { ToolContract } from "../contracts/toolContractTypes.js";
import type { AnalysisViewRequest } from "../domain/analysisView/analysisViewRequest.js";
import { ok } from "../domain/result.js";
import { deliverApplicationExecution } from "./deliverApplicationExecution.js";
import type { EvidenceMcpServer } from "./EvidenceMcpServer.js";

export const deliverInvestigationWorkflow = (
  server: EvidenceMcpServer,
  session: BinarySessionPort,
  contract: ToolContract,
  computed: AnalysisResultWithSources<InvestigationWorkflowExecution>,
  view: AnalysisViewRequest | undefined,
  signal: AbortSignal,
) => {
  const record = session.recordEvidence.bind(session);
  const evidenceForAnalysis = session.evidenceForAnalysis.bind(session);
  const completed = retainAnalysisResultSources(
    contract.name,
    record,
    computed,
    { evidenceForAnalysis },
  );
  if (!completed.ok)
    return server.delivery.toPartialErrorToolResult(
      completed.error,
      contract.returnsTargetContent,
      record,
    );
  const { evidence, sources, unknown } = completed.value;
  const retained = recordEvidenceSources(record, sources, {
    evidence,
    evidenceForAnalysis,
  });
  if (!retained.ok) return server.delivery.toCallToolResult(retained, contract);
  const recorded =
    unknown === undefined
      ? session.recordEvidence(evidence)
      : session.recordEvidenceWithUnknown(evidence, unknown);
  if (view !== undefined) {
    if (!recorded.ok)
      return server.delivery.toCallToolResult(recorded, contract);
    return deliverApplicationExecution(
      server.delivery,
      {
        evidenceById: evidenceForAnalysis,
        recordEvidence: record,
      },
      contract,
      { retainedEvidence: evidence },
      view,
      signal,
    );
  }
  return server.delivery.toSummarizableEvidenceToolResult(
    evidence,
    contract,
    recorded.ok ? ok(evidence) : recorded,
    undefined,
    (summary) => session.recordEvidence(summary),
  );
};
