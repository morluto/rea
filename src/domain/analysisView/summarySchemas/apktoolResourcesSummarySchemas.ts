import { z } from "zod";

import { knownCoverageStatusSchema } from "../../coverage.js";
import { apktoolResourceIdSchema } from "../../apktool/apktoolResourceAnalysis.js";
import {
  apktoolManifestViewRequestSchema,
  apktoolResourceIdsViewRequestSchema,
  apktoolStringsViewRequestSchema,
} from "../../apktool/apktoolResourcesQuery.js";
import {
  producerSummarySchema,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import {
  apktoolManifestPageItemSchema,
  apktoolResourceIdsSummarySchema,
  apktoolResourcesSummarySchema,
  apktoolStringRowSchema,
  apktoolStringTableSummarySchema,
} from "../apktoolResourcesView.js";

export const apktoolResourcesSummaryViewResultSchema = producerSummarySchema(
  "decode_android_resources",
  apktoolResourcesSummarySchema,
);
const { parent_operation } = apktoolResourcesSummaryViewResultSchema.shape;

export const apktoolStringsViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("android-resources"),
  facet: z.literal("strings"),
  parent_operation,
  view: apktoolStringsViewRequestSchema,
  tables: z.array(apktoolStringTableSummarySchema),
  decode_coverage: knownCoverageStatusSchema,
  items: z.array(apktoolStringRowSchema),
  byte_limited: z.boolean(),
});

export const apktoolManifestViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("android-resources"),
  facet: z.literal("manifest"),
  parent_operation,
  view: apktoolManifestViewRequestSchema,
  item: apktoolManifestPageItemSchema,
});

export const apktoolResourceIdsViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("android-resources"),
  facet: z.literal("resource_ids"),
  parent_operation,
  view: apktoolResourceIdsViewRequestSchema,
  table: apktoolResourceIdsSummarySchema,
  items: z.array(apktoolResourceIdSchema),
  byte_limited: z.boolean(),
});

export const apktoolResourcesPageViewResultSchema = z.discriminatedUnion(
  "facet",
  [
    apktoolStringsViewResultSchema,
    apktoolManifestViewResultSchema,
    apktoolResourceIdsViewResultSchema,
  ],
);
