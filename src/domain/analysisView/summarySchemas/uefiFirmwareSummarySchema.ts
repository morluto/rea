import { z } from "zod";
import {
  producerSummarySchema,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import {
  uefiFirmwarePageContextSchema,
  uefiFirmwareSummarySchema,
  uefiFirmwareViewItemsSchema,
  uefiFirmwareViewRequestSchema,
} from "../uefiFirmwareView.js";

export const uefiFirmwareSummaryViewResultSchema = producerSummarySchema(
  "inspect_uefi_firmware",
  uefiFirmwareSummarySchema,
);

export const uefiFirmwarePageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("uefi-firmware"),
  parent_operation: z.literal("inspect_uefi_firmware"),
  view: uefiFirmwareViewRequestSchema,
  uefi_firmware: uefiFirmwarePageContextSchema,
  items: uefiFirmwareViewItemsSchema,
});
