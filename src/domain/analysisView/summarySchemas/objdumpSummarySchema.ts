import { z } from "zod";
import { analysisTextPageItemSchema } from "../analysisViewText.js";
import {
  artifactSchema,
  summaryViewResultBase,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import {
  commandSummaryContext,
  objdumpCommandSummarySchema,
  objdumpOutputCaptureSchema,
  objdumpOutputViewRequestSchema,
} from "../commandObservationView.js";

const objdumpContext = {
  ...commandSummaryContext,
  parent_operation: z.literal("inspect_with_objdump"),
  artifact: artifactSchema.nullable(),
};

export const objdumpSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  ...objdumpContext,
  summary: objdumpCommandSummarySchema,
});

export const objdumpOutputViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  ...objdumpContext,
  kind: z.literal("objdump-output"),
  view: objdumpOutputViewRequestSchema,
  item: analysisTextPageItemSchema,
  capture: objdumpOutputCaptureSchema,
});
