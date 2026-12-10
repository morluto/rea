import { producerSummarySchema } from "../analysisViewBase.js";
import { evmSummarySchema } from "../evmInterfaceView.js";

/** Exact inferred-interface summary for EVM's caller-selected delivery. */
export const evmInterfaceSummaryViewResultSchema = producerSummarySchema(
  "inspect_evm_interface",
  evmSummarySchema,
);
