import { producerSummarySchema } from "../analysisViewBase.js";
import { managedSummarySchema } from "../managedArtifactView.js";
import { managedMemberSummarySchema } from "../managedMemberViewSchemas.js";

/** Exact metadata overview for the managed artifact's selected delivery. */
export const managedArtifactSummaryViewResultSchema = producerSummarySchema(
  "inspect_managed_artifact",
  managedSummarySchema,
);

/** Exact member selection, coverage and counts for the selected delivery. */
export const managedMemberSummaryViewResultSchema = producerSummarySchema(
  "inspect_managed_members",
  managedMemberSummarySchema,
);
