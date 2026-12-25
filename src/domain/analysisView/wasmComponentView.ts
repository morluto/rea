import { z } from "zod";
import { wasmComponentSchema } from "../wasm/wasmComponent.js";
import {
  artifactSummaryView,
  producerSummarySchema,
} from "./analysisViewBase.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";

const operation = "inspect_wasm_component";
const count = z.int().nonnegative();
const wasmComponentSummarySchema = wasmComponentSchema
  .pick({ artifact: true, decoder: true, validation: true })
  .extend({
    coverage_status: wasmComponentSchema.shape.coverage.shape.status,
    component_count: count,
    type_scope_count: count,
    not_decoded_count: count,
  });

export const wasmComponentSummaryViewResultSchema = producerSummarySchema(
  operation,
  wasmComponentSummarySchema,
);

export const projectWasmComponentView = createSummaryReportProjector(
  wasmComponentSchema,
  "WebAssembly component Evidence supports the summary view.",
  (parent, view, report) =>
    artifactSummaryView(parent, view, {
      operation,
      summary: {
        artifact: report.artifact,
        decoder: report.decoder,
        validation: report.validation,
        coverage_status: report.coverage.status,
        component_count: report.components.length,
        type_scope_count: report.type_scopes.length,
        not_decoded_count: report.coverage.not_decoded.length,
      },
      examined: report.components.length,
      reportLimitations: report.limitations,
    }),
);
