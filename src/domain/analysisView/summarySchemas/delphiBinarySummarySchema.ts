import { z } from "zod";
import { summaryViewResultBase } from "../analysisViewBase.js";
import { delphiBinarySummarySchema } from "../delphiBinaryView.js";

export const delphiBinarySummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.literal("inspect_delphi_binary"),
  summary: delphiBinarySummarySchema,
});
