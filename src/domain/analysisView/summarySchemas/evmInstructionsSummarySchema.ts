import { producerSummarySchema } from "../analysisViewBase.js";
import { evmInstructionsSummarySchema } from "../evmInstructionsView.js";

export const evmInstructionsSummaryViewResultSchema = producerSummarySchema(
  "inspect_evm_instructions",
  evmInstructionsSummarySchema,
);
