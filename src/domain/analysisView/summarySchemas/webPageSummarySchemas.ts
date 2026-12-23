import { z } from "zod";
import {
  artifactSchema,
  summaryViewResultBase,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import { webPageInspectionSchema } from "../../browserObservationSchemas.js";
import {
  webPageSectionSchema,
  webPageSummarySchema,
  webPageViewItemsSchema,
  webPageViewRequestSchema,
} from "../webPageView.js";

export const webPageSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  artifact: artifactSchema.nullable(),
  parent_operation: z.literal("inspect_web_page"),
  target_url: z.string(),
  summary: webPageSummarySchema,
});

export const webPagePageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  artifact: artifactSchema.nullable(),
  kind: z.literal("web-page"),
  parent_operation: z.literal("inspect_web_page"),
  target_url: z.string(),
  view: webPageViewRequestSchema,
  completeness: webPageInspectionSchema.shape.completeness,
  section: webPageSectionSchema,
  items: webPageViewItemsSchema,
});
