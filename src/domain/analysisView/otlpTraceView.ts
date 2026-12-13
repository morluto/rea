import { z } from "zod";
import {
  otlpTraceSchema,
  OTLP_TRACE_OPERATION,
} from "../otlpTrace/otlpTrace.js";
import { ok } from "../result.js";
import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

export const otlpTraceSummarySchema = otlpTraceSchema
  .pick({ artifact: true, format: true, summary: true, source_coverage: true })
  .extend({
    resource_count: z.int().nonnegative(),
    scope_count: z.int().nonnegative(),
  });

/** Project retained format facts; the complete collection stays in the parent. */
export const projectOtlpTraceView = createSummaryReportProjector(
  otlpTraceSchema,
  "OtlpTrace Evidence supports the summary view; retrieve the parent Evidence for the complete inventory.",
  (parent, view, report) =>
    ok({
      ...viewParentIdentity(parent, OTLP_TRACE_OPERATION),
      ...artifactSummaryViewFields(view, {
        artifact: report.artifact,
        format: report.format,
        summary: report.summary,
        source_coverage: report.source_coverage,
        resource_count: report.resources.length,
        scope_count: report.scopes.length,
      }),
      limitations: boundedViewLimitations(parent, report.limitations),
      unknowns: [
        "Recording completeness and cross-clock timing remain unknown.",
      ],
    }),
);
