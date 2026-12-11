import { viewParentIdentity } from "./viewParentIdentity.js";
import { evtxArchiveSchema } from "../evtxArchive/evtxArchive.js";
import { ok } from "../result.js";
import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";
import {
  completeDelivery,
  summaryDelivery,
  summaryViewSchema,
} from "./analysisViewShape.js";

/** Records are paged by the tool's own `offset`, so summary is the only retained view. */
export const evtxArchiveCompleteDeliveryShape = completeDelivery();
export const evtxArchiveSummaryDeliveryShape =
  summaryDelivery(summaryViewSchema);

export const evtxArchiveSummarySchema = evtxArchiveSchema.pick({
  artifact: true,
  file_version: true,
  page: true,
  summary: true,
  source_coverage: true,
});
/** Project retained format facts; the complete collection stays in the parent. */
export const projectEvtxArchiveView = createSummaryReportProjector(
  evtxArchiveSchema,
  "EvtxArchive Evidence supports the summary view; retrieve the parent Evidence for the complete inventory.",
  (parent, view, report) =>
    ok({
      ...viewParentIdentity(parent, "inspect_evtx_archive"),
      ...artifactSummaryViewFields(view, {
        artifact: report.artifact,
        file_version: report.file_version,
        page: report.page,
        summary: report.summary,
        source_coverage: report.source_coverage,
      }),
      limitations: boundedViewLimitations(parent, report.limitations),
      unknowns: ["Event templates and binary payloads are not decoded."],
    }),
);
