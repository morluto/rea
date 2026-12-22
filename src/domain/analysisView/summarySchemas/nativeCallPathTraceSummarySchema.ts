import { z } from "zod";
import { artifactSchema, summaryViewResultBase } from "../analysisViewBase.js";
import { nativeCallPathTraceSummarySchema } from "../nativeCallPathTraceView.js";
import { nativeViewSourceContext } from "../nativeViewContext.js";

export const nativeCallPathTraceSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  ...nativeViewSourceContext,
  artifact: artifactSchema.nullable(),
  parent_operation: z.literal("trace_call_path"),
  summary: nativeCallPathTraceSummarySchema,
});
