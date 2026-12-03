import { z } from "zod";
import { summaryViewResultBase } from "../analysisViewBase.js";
import { peResourcesSummarySchema } from "../peResourcesView.js";

export const peResourcesSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.literal("inspect_pe_resources"),
  summary: peResourcesSummarySchema,
});
