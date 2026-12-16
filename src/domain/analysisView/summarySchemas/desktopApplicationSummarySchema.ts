import { producerSummarySchema } from "../analysisViewBase.js";
import { desktopSummarySchema } from "../desktopApplicationView.js";

export const desktopApplicationSummaryViewResultSchema = producerSummarySchema(
  "inspect_desktop_application",
  desktopSummarySchema,
);
