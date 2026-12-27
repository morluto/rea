import { producerSummarySchema } from "../analysisViewBase.js";
import { unknownableViewCoverageSchema } from "../analysisViewCoverage.js";
import { evmSummarySchema } from "../evmInterfaceView.js";

export const evmInterfaceSummaryViewResultSchema = producerSummarySchema(
  "inspect_evm_interface",
  evmSummarySchema,
).extend({ coverage: unknownableViewCoverageSchema });
