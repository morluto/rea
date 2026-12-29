import { projectAnalysisView } from "../../src/domain/analysisView/analysisView.js";
import type { AnalysisViewParent } from "../../src/domain/analysisView/analysisViewParent.js";
import { analysisViewRequestSchema } from "../../src/domain/analysisView/analysisViewRequest.js";

export const projectView = (parent: AnalysisViewParent, view: unknown) => {
  const result = projectAnalysisView(
    parent,
    analysisViewRequestSchema.parse(view),
  );
  if (!result.ok) throw result.error;
  return result.value;
};
