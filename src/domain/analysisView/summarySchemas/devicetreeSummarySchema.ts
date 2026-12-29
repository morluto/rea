import { producerSummarySchema } from "../analysisViewBase.js";
import { devicetreeSummarySchema } from "../devicetreeView.js";

export const devicetreeSummaryViewResultSchema = producerSummarySchema(
  "inspect_devicetree",
  devicetreeSummarySchema,
);
