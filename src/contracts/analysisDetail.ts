import { z } from "zod";

import { evidenceResultOf } from "./toolOutputSchemaPrimitives.js";

export const analysisDetailSchema = z
  .enum(["complete", "summary"])
  .optional()
  .describe(
    "Omitted detail returns complete Evidence within the agent result budget when the session retains Evidence and offers inspect_analysis_view. An over-budget result returns a retained summary if it fits. If the summary exceeds the budget or cannot be retained, follow details.reported_limits.agent_budget.next to page complete Evidence. Other sessions return complete Evidence within the transport limit. complete requests full inline Evidence within that limit. summary requests a retained summary. Page its parent through normalized_result.parent_evidence_id.",
  );

export const analysisDetailCompleteDefaultSchema = analysisDetailSchema.meta({
  default: "complete",
});

export const analysisDetailSummaryDefaultSchema = z
  .enum(["complete", "summary"])
  .default("summary")
  .describe(
    "summary (default) returns a compact dossier and retains the complete analyze_function Evidence in this session; page pseudocode, references and value-flow through normalized_result.parent_evidence_id with inspect_analysis_view. complete returns the full dossier inline.",
  );

export const analysisDetailOutputSchemaOf = <
  Analysis extends z.ZodType,
  Summary extends z.ZodType,
>(
  analysis: Analysis,
  summary: Summary,
) => evidenceResultOf(z.union([analysis, summary]));
