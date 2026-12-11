import { z } from "zod";
import { summaryViewResultBase } from "../analysisViewBase.js";
import { firmwareRegisterBitfieldsSummarySchema } from "../firmwareRegisterBitfieldsView.js";

export const firmwareRegisterBitfieldsSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.literal("inspect_firmware_register_bitfields"),
  summary: firmwareRegisterBitfieldsSummarySchema,
});
