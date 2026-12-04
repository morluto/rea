import { z } from "zod";
import {
  summaryViewResultBase,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import {
  firmwareMmioPageContextSchema,
  firmwareMmioSummarySchema,
  firmwareMmioViewItemsSchema,
  firmwareMmioViewRequestSchema,
} from "../firmwareMmioView.js";

export const firmwareMmioSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.literal("inspect_firmware_mmio"),
  summary: firmwareMmioSummarySchema,
});

export const firmwareMmioPageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("firmware-mmio"),
  parent_operation: z.literal("inspect_firmware_mmio"),
  view: firmwareMmioViewRequestSchema,
  mmio: firmwareMmioPageContextSchema,
  items: firmwareMmioViewItemsSchema,
});
