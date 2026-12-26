import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { jvmSourceSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/jvmSourceSummarySchema.js";
import type { Result } from "../../domain/result.js";
import type { AnalysisViewRequest } from "../../domain/analysisView/analysisViewRequest.js";
import type { AnalysisViewProjection } from "../../domain/analysisView/analysisViewProjection.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  projectEvidenceSummary,
  projectPreparedView,
  type ReadyAnalysisViewInput,
  viewBudgetBytes,
} from "./AnalysisViewEvidence.js";

const jvmSourceOperation: typeof jvmSourceSummaryViewResultSchema.shape.parent_operation.value =
  "decompile_jvm_artifact";

const prepareSourceSummary = async (
  parent: Evidence,
  view: AnalysisViewRequest,
): Promise<AnalysisViewProjection | undefined> => {
  if (view.kind !== "summary" || parent.operation !== jvmSourceOperation)
    return undefined;
  const { prepareJvmSourceSummary } =
    await import("../../domain/analysisView/jvmSourceView.js");
  return prepareJvmSourceSummary(view);
};

export const inspectDeliveredView = async (
  evidence: Evidence,
  view: AnalysisViewRequest,
  agentBudgetSeed?: string,
): Promise<Result<Evidence, AnalysisError>> => {
  const input: ReadyAnalysisViewInput = {
    source: { kind: "inline", evidence },
    view,
  };
  const projection = await prepareSourceSummary(evidence, view);
  if (projection !== undefined)
    return projectPreparedView(
      input,
      undefined,
      viewBudgetBytes(agentBudgetSeed),
      projection,
    );
  const { inspectAnalysisViewValidated } =
    await import("./AnalysisViewService.js");
  return inspectAnalysisViewValidated(input, undefined, agentBudgetSeed);
};

export const summarizeDeliveredEvidence = async (
  evidence: Evidence,
): Promise<Result<Evidence, AnalysisError>> => {
  const projection = await prepareSourceSummary(evidence, { kind: "summary" });
  if (projection !== undefined)
    return projectEvidenceSummary(evidence, projection);
  const { summarizeOverBudgetEvidence } =
    await import("./AnalysisViewService.js");
  return summarizeOverBudgetEvidence(evidence);
};
