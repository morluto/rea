import { z } from "zod";
import { summaryViewResultBase } from "../analysisViewBase.js";
import { peImportsSummarySchema } from "../peImportsView.js";

export const peImportsSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.literal("inspect_pe_imports"),
  summary: peImportsSummarySchema,
});
