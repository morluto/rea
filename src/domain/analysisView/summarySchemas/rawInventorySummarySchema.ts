import { z } from "zod";
import {
  summaryViewResultBase,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import {
  rawInventoryPageContextSchema,
  rawInventorySummarySchema,
  rawInventoryViewItemsSchema,
  rawInventoryViewRequestSchema,
} from "../rawInventoryView.js";

export const rawInventorySummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  summary: rawInventorySummarySchema,
  parent_operation: z.literal("inspect_raw_inventory"),
});

export const rawInventoryPageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("raw-inventory"),
  view: rawInventoryViewRequestSchema,
  raw_inventory: rawInventoryPageContextSchema,
  items: rawInventoryViewItemsSchema,
  parent_operation: z.literal("inspect_raw_inventory"),
});
