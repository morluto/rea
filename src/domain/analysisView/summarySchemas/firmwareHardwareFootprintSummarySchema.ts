import { z } from "zod";
import { summaryViewResultBase } from "../analysisViewBase.js";
import { firmwareHardwareFootprintSummarySchema } from "../firmwareHardwareFootprintView.js";

export const firmwareHardwareFootprintSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.literal("inspect_firmware_hardware_footprint"),
  summary: firmwareHardwareFootprintSummarySchema,
});
