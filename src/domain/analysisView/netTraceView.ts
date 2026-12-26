import { viewParentIdentity } from "./viewParentIdentity.js";
import { netTraceSchema } from "../netTrace/netTrace.js";
import { boundedList } from "../boundedList.js";
import { ok } from "../result.js";
import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";
import {
  completeDelivery,
  summaryDelivery,
  summaryViewSchema,
} from "./analysisViewShape.js";

const SUMMARY_PROVIDERS = 20;
const SUMMARY_DIAGNOSTICS = 5;

export const netTraceCompleteDeliveryShape = completeDelivery();
export const netTraceSummaryDeliveryShape = summaryDelivery(summaryViewSchema);

export const netTraceSummarySchema = netTraceSchema
  .pick({
    artifact: true,
    format_version: true,
    recording: true,
    time_range: true,
    providers: true,
    page: true,
    summary: true,
    source_coverage: true,
  })
  .extend({
    loss: netTraceSchema.shape.loss.omit({ threads: true }),
  });

export const projectNetTraceView = createSummaryReportProjector(
  netTraceSchema,
  "NetTrace Evidence supports the summary view; retrieve the parent Evidence for the complete inventory.",
  (parent, view, report) => {
    const providers = boundedList(report.providers, SUMMARY_PROVIDERS);
    const diagnostics = boundedList(report.diagnostics, SUMMARY_DIAGNOSTICS);
    return ok({
      ...viewParentIdentity(parent, "inspect_nettrace"),
      ...artifactSummaryViewFields(view, {
        artifact: report.artifact,
        format_version: report.format_version,
        recording: report.recording,
        time_range: report.time_range,
        providers: [...providers.items],
        page: report.page,
        loss: {
          lost_events: report.loss.lost_events,
          threads_with_loss: report.loss.threads_with_loss,
        },
        summary: report.summary,
        source_coverage: report.source_coverage,
      }),
      limitations: boundedViewLimitations(parent, report.limitations),
      unknowns: [
        report.source_coverage.payloads === "not-decoded"
          ? "Event payloads are not decoded and stacks are not resolved."
          : "Stacks are not resolved.",
        ...diagnostics.items.map(({ code, message }) => `${code}: ${message}`),
        ...(diagnostics.omitted === 0
          ? []
          : [
              `${diagnostics.omitted} more diagnostics are in the parent Evidence.`,
            ]),
        ...(providers.omitted === 0
          ? []
          : [
              `${providers.omitted} listed providers with fewer events are in the parent Evidence.`,
            ]),
      ],
    });
  },
);
