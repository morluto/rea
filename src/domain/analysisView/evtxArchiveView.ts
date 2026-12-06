import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { evtxArchiveSchema } from "../evtxArchive/evtxArchive.js";
import { ok } from "../result.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  assertOwnedView,
  summaryViewSchema,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";

/** Records are paged by the tool's own `offset`, so summary is the only retained view. */
export const evtxArchiveCompleteDeliveryShape = {
  detail: z.literal("complete").optional().default("complete"),
  view: z.never().exactOptional(),
};
export const evtxArchiveSummaryDeliveryShape = {
  detail: z.literal("summary"),
  view: summaryViewSchema.exactOptional(),
};

export const evtxArchiveSummarySchema = evtxArchiveSchema.pick({
  artifact: true,
  file_version: true,
  page: true,
  summary: true,
  source_coverage: true,
});
const readReport = createAnalysisViewResultReader(evtxArchiveSchema);

/** Project retained format facts; the complete collection stays in the parent. */
export const projectEvtxArchiveView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  if (view.kind !== "summary")
    return invalidAnalysisView(
      "EvtxArchive Evidence supports the summary view; retrieve the parent Evidence for the complete inventory.",
    );
  assertOwnedView<SummaryAnalysisView>(view, "summary");
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const {
    kind,
    view: summaryView,
    ...fields
  } = artifactSummaryViewFields(view, {
    artifact: report.artifact,
    file_version: report.file_version,
    page: report.page,
    summary: report.summary,
    source_coverage: report.source_coverage,
  });
  return ok({
    kind,
    view: summaryView,
    ...viewParentIdentity(parent, "inspect_evtx_archive"),
    ...fields,
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns: ["Event templates and binary payloads are not decoded."],
  });
};
