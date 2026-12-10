import { producerSummarySchema } from "../analysisViewBase.js";
import { espNvsSummarySchema } from "../espNvsView.js";

export const espNvsSummaryViewResultSchema = producerSummarySchema(
  "inspect_esp_nvs",
  espNvsSummarySchema,
);
