import { z } from "zod";
import {
  producerSummarySchema,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import {
  firmwareMmioPageContextSchema,
  firmwareMmioSummarySchema,
  firmwareMmioViewItemsSchema,
  firmwareMmioViewRequestSchema,
} from "../firmwareMmioView.js";

export const firmwareMmioSummaryViewResultSchema = producerSummarySchema(
  "inspect_firmware_mmio",
  firmwareMmioSummarySchema,
);

export const firmwareMmioPageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("firmware-mmio"),
  parent_operation: z.literal("inspect_firmware_mmio"),
  view: firmwareMmioViewRequestSchema,
  mmio: firmwareMmioPageContextSchema,
  items: firmwareMmioViewItemsSchema,
});
