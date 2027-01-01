import { z } from "zod";

import { evidenceResultOf } from "./toolOutputSchemaPrimitives.js";

export const analysisDetailSchema = z
  .enum(["complete", "summary"])
  .optional()
  .describe(
    "complete (default) requests inline Evidence within transport limits. summary retains it. Page normalized_result.parent_evidence_id via inspect_analysis_view if enabled. Over budget with paging, expect summary or details.reported_limits.agent_budget.next.",
  );

export const analysisDetailCompleteDefaultSchema = analysisDetailSchema.meta({
  default: "complete",
});

export const analysisDetailSummaryDefaultSchema = z
  .enum(["complete", "summary"])
  .default("summary")
  .describe(
    "summary (default) returns a compact dossier and retains the complete analyze_function Evidence in this session; page pseudocode, references and value-flow through normalized_result.parent_evidence_id with inspect_analysis_view if enabled. complete returns the full dossier inline.",
  );

export const analysisDetailOutputSchemaOf = <
  Analysis extends z.ZodType,
  Summary extends z.ZodType,
>(
  analysis: Analysis,
  summary: Summary,
) => evidenceResultOf(z.union([analysis, summary]));
