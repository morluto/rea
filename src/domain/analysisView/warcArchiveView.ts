import { warcArchiveSchema } from "../warcArchive/warcArchive.js";
import { ok } from "../result.js";
import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

export const warcArchiveSummarySchema = warcArchiveSchema.pick({
  artifact: true,
  compression: true,
  decoded_bytes: true,
  summary: true,
  source_coverage: true,
});

/** Project retained format facts; the complete collection stays in the parent. */
export const projectWarcArchiveView = createSummaryReportProjector(
  warcArchiveSchema,
  "WarcArchive Evidence supports the summary view; retrieve the parent Evidence for the complete inventory.",
  (parent, view, report) =>
    ok({
      ...viewParentIdentity(parent, "inspect_warc_archive"),
      ...artifactSummaryViewFields(view, {
        artifact: report.artifact,
        compression: report.compression,
        decoded_bytes: report.decoded_bytes,
        summary: report.summary,
        source_coverage: report.source_coverage,
      }),
      limitations: boundedViewLimitations(parent, report.limitations),
      unknowns: [
        "HTTP payload bodies and declared digests are not decoded or verified.",
      ],
    }),
);
