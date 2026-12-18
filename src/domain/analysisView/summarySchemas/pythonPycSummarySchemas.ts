import { z } from "zod";
import {
  producerSummarySchema,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import {
  pythonPycSummarySchema,
  pythonPycViewItemsSchema,
  pythonPycViewRequestSchema,
} from "../pythonPycView.js";

export const pythonPycSummaryViewResultSchema = producerSummarySchema(
  "inspect_python_pyc",
  pythonPycSummarySchema,
);

export const pythonPycCodeObjectsViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("python-pyc"),
  parent_operation: z.literal("inspect_python_pyc"),
  view: pythonPycViewRequestSchema,
  pyc: pythonPycSummarySchema,
  items: pythonPycViewItemsSchema,
});
