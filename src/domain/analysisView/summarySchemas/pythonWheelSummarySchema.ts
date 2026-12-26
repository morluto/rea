import { producerSummarySchema } from "../analysisViewBase.js";
import { pythonWheelSummarySchema } from "../pythonWheelView.js";

export const pythonWheelSummaryViewResultSchema = producerSummarySchema(
  "inspect_python_wheel",
  pythonWheelSummarySchema,
);
