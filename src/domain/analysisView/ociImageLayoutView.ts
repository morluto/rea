import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { ociImageLayoutSchema } from "../oci/imageLayout.js";
import { ok } from "../result.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";
import {
  boundedViewLimitations,
  completeWithinViewCoverage,
} from "./analysisViewCoverage.js";

/** Layout identity and counts; index rows, images and blobs stay in the complete parent. */
export const ociImageLayoutSummarySchema = ociImageLayoutSchema
  .pick({
    artifact: true,
    coverage: true,
  })
  .extend({
    index_count: z.int().nonnegative(),
    image_count: z.int().nonnegative(),
    blob_count: z.int().nonnegative(),
    finding_count: z.int().nonnegative(),
    finding_kinds: z.array(z.string().min(1)),
    limitation_count: z.int().nonnegative(),
  });

/** Summarize retained OCI image-layout facts without reopening the directory. */
export const projectOciImageLayoutView = createSummaryReportProjector(
  ociImageLayoutSchema,
  "OCI image layout Evidence supports the summary view.",
  (parent, view, report) => {
    return ok({
      ...viewParentIdentity(parent, "inspect_oci_image_layout"),
      artifact: {
        path: report.artifact.path,
        sha256: report.artifact.snapshot_sha256,
      },
      limitations: boundedViewLimitations(parent, report.limitations),
      unknowns: [],
      kind: "summary" as const,
      view,
      summary: {
        artifact: report.artifact,
        coverage: report.coverage,
        index_count: report.indexes.length,
        image_count: report.images.length,
        blob_count: report.blobs.length,
        finding_count: report.findings.length,
        finding_kinds: [
          ...new Set(report.findings.map((finding) => finding.kind)),
        ],
        limitation_count: report.limitations.length,
      },
      coverage: completeWithinViewCoverage(report.images.length),
    });
  },
);
