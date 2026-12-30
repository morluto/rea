import { z } from "zod";
import { summaryViewResultBase } from "../analysisViewBase.js";
import { autoitAutohotkeySummarySchema } from "../autoitAutohotkeyView.js";

export const autoitAutohotkeySummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.literal("inspect_autoit_autohotkey"),
  summary: autoitAutohotkeySummarySchema,
});
