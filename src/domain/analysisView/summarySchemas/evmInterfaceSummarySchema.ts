import { producerSummarySchema } from "../analysisViewBase.js";
import { evmSummarySchema } from "../evmInterfaceView.js";

export const evmInterfaceSummaryViewResultSchema = producerSummarySchema(
  "inspect_evm_interface",
  evmSummarySchema,
);
