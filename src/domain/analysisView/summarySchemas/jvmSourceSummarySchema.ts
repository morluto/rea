import { z } from "zod";
import { jvmResultSchemas } from "../../jvm/jvmAnalysis.js";
import { producerSummarySchema } from "../analysisViewBase.js";

const exported = jvmResultSchemas.decompile_jvm_artifact;
const count = z.int().nonnegative();

export const jvmSourceSummaryViewResultSchema = producerSummarySchema(
  "decompile_jvm_artifact",
  exported
    .omit({
      target: true,
      dependencies: true,
      sources: true,
      diagnostics: true,
      limitations: true,
    })
    .extend({
      target_bytes: exported.shape.target.shape.bytes,
      source_count: count,
      dependency_count: count,
      diagnostics: exported.shape.diagnostics
        .omit({ stdout: true, stderr: true })
        .extend({
          stdout_code_units: count,
          stderr_code_units: count,
        }),
    }),
);
