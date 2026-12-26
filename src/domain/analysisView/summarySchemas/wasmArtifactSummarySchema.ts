import { producerSummarySchema } from "../analysisViewBase.js";
import { wasmSummarySchema } from "../wasmArtifactView.js";

export const wasmArtifactSummaryViewResultSchema = producerSummarySchema(
  "inspect_wasm_artifact",
  wasmSummarySchema,
);
