import { producerSummarySchema } from "../analysisViewBase.js";
import { wasmSummarySchema } from "../wasmArtifactView.js";

/** Exact summary carrier for WASM inspection's optional delivery contract. */
export const wasmArtifactSummaryViewResultSchema = producerSummarySchema(
  "inspect_wasm_artifact",
  wasmSummarySchema,
);
