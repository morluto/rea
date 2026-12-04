import { z } from "zod";
import { summaryViewResultBase } from "../analysisViewBase.js";
import { visualBasicSummarySchema } from "../visualBasicView.js";

export const visualBasicSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.literal("inspect_visual_basic"),
  summary: visualBasicSummarySchema,
});
