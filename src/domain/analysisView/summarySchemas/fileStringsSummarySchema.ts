import { z } from "zod";
import {
  summaryViewResultBase,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import {
  fileStringsPageContextSchema,
  fileStringsSummarySchema,
  fileStringsViewItemsSchema,
  fileStringsViewRequestSchema,
} from "../fileStringsView.js";

export const fileStringsSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  summary: fileStringsSummarySchema,
  parent_operation: z.literal("inspect_file_strings"),
});

/** One index page of the retained strings. */
export const fileStringsPageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("file-strings"),
  view: fileStringsViewRequestSchema,
  file_strings: fileStringsPageContextSchema,
  items: fileStringsViewItemsSchema,
  parent_operation: z.literal("inspect_file_strings"),
});
