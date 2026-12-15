import { z } from "zod";
import {
  producerSummarySchema,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import { nullableCollectionViewCoverageSchema } from "../analysisViewCoverage.js";
import {
  erlangBeamSummarySchema,
  erlangBeamViewPageSchema,
  erlangBeamViewRequestSchema,
} from "../erlangBeamView.js";

export const erlangBeamSummaryViewResultSchema = producerSummarySchema(
  "inspect_erlang_beam",
  erlangBeamSummarySchema,
);

export const erlangBeamTableViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  coverage: nullableCollectionViewCoverageSchema,
  kind: z.literal("beam"),
  parent_operation: z.literal("inspect_erlang_beam"),
  view: erlangBeamViewRequestSchema,
  beam: erlangBeamSummarySchema,
  page: erlangBeamViewPageSchema,
});
