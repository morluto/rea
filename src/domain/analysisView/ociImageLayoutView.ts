import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { ociImageLayoutSchema } from "../oci/imageLayout.js";
import { completeSummaryView } from "./analysisViewBase.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { readOciImageLayoutSummary } from "./ociImageLayoutReport.js";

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

export function* projectOciImageLayoutViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "OCI image layout Evidence supports the summary view.",
    );
  const parsed = yield* readOciImageLayoutSummary(parent);
  if (!parsed.ok) return parsed;
  const { limitations, ...summary } = parsed.value;
  const result = completeSummaryView(
    {
      ...viewParentIdentity(parent, "inspect_oci_image_layout"),
      artifact: {
        path: summary.artifact.path,
        sha256: summary.artifact.snapshot_sha256,
      },
      limitations: boundedViewLimitations(parent, limitations),
      unknowns: [],
    },
    view,
    { ...summary, limitation_count: limitations.length },
    summary.image_count,
  );
  yield;
  return result;
}

export const projectOciImageLayoutView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectOciImageLayoutViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
