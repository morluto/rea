import { rawInventorySummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/rawInventorySummarySchema.js";
import { rawInventorySchema } from "../../domain/native/rawInventory.js";
import { analysisDetailOutputSchemaOf } from "../analysisDetail.js";

export const rawInventoryOutputSchema = analysisDetailOutputSchemaOf(
  rawInventorySchema,
  rawInventorySummaryViewResultSchema,
);
