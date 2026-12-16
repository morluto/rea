import { z } from "zod";
import {
  artifactSchema,
  summaryViewResultBase,
  viewResultBaseFields,
  viewPageVariants,
} from "../analysisViewBase.js";
import {
  featureTraceSummarySchema,
  featureTraceViewCollections,
  featureTraceViewContextSchema,
} from "../featureTraceView.js";

export const featureTraceSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  artifact: artifactSchema.nullable(),
  parent_operation: z.literal("trace_application_feature"),
  summary: featureTraceSummarySchema,
});

const featureTracePage = <
  Collection extends keyof typeof featureTraceViewCollections,
>(
  collection: Collection,
) =>
  z.strictObject({
    ...viewResultBaseFields,
    ...featureTraceViewContextSchema.shape,
    kind: z.literal("feature-trace"),
    artifact: artifactSchema.nullable(),
    parent_operation: z.literal("trace_application_feature"),
    view: featureTraceViewCollections[collection].request,
    items: featureTraceViewCollections[collection].rows,
  });

export const featureTraceViewResultSchema = viewPageVariants(
  z.literal("feature-trace"),
  featureTracePage("paths"),
  featureTracePage("nodes"),
  featureTracePage("edges"),
  featureTracePage("seed_matches"),
  featureTracePage("native_handoffs"),
);
