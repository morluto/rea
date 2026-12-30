import { producerSummarySchema } from "../analysisViewBase.js";
import { firmwareArchitectureCandidatesSummarySchema } from "../firmwareArchitectureCandidatesView.js";

export const firmwareArchitectureCandidatesSummaryViewResultSchema =
  producerSummarySchema(
    "inspect_firmware_architecture_candidates",
    firmwareArchitectureCandidatesSummarySchema,
  );
