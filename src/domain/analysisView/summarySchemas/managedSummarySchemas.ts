import { producerSummarySchema } from "../analysisViewBase.js";
import { managedSummarySchema } from "../managedArtifactView.js";
import { managedMemberSummarySchema } from "../managedMemberViewSchemas.js";

export const managedArtifactSummaryViewResultSchema = producerSummarySchema(
  "inspect_managed_artifact",
  managedSummarySchema,
);

export const managedMemberSummaryViewResultSchema = producerSummarySchema(
  "inspect_managed_members",
  managedMemberSummarySchema,
);
