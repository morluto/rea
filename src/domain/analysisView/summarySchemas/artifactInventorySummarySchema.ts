import { z } from "zod";
import { summaryViewResultBase } from "../analysisViewBase.js";
import { artifactInventorySummarySchema } from "../artifactInventoryView.js";

export const artifactInventorySummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.enum(["inspect_artifact", "inventory_artifact"]),
  summary: artifactInventorySummarySchema,
});
