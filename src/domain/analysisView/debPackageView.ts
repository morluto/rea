import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { debPackageSchema } from "../deb/debPackage.js";
import { ok } from "../result.js";
import type { AdmittedView } from "./analysisViewShape.js";
import {
  createSummaryReportReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";

/** Package identity and counts; member rows and relationships stay in the complete parent. */
export const debPackageSummarySchema = debPackageSchema
  .pick({
    artifact: true,
    ar: true,
    coverage: true,
  })
  .extend({
    package: z.string().min(1).nullable(),
    version: z.string().min(1).nullable(),
    architecture: z.string().min(1).nullable(),
    relationship_group_count: z.int().nonnegative(),
    maintainer_script_count: z.int().nonnegative(),
    data_entry_count: z.int().nonnegative(),
    issue_count: z.int().nonnegative(),
    limitation_count: z.int().nonnegative(),
  });

const readReport = createSummaryReportReader(
  debPackageSchema,
  "Debian package Evidence supports the summary view.",
);

const relationshipGroupCount = (
  relationships: Record<string, readonly unknown[] | null>,
): number =>
  Object.values(relationships).reduce(
    (total, groups) => total + (groups?.length ?? 0),
    0,
  );

/** Summarize retained Debian package facts without reopening the .deb. */
export const projectDebPackageView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const parsed = readReport(parent, admitted);
  if (!parsed.ok) return parsed;
  const { view, report } = parsed.value;
  const summary = {
    artifact: report.artifact,
    ar: report.ar,
    coverage: report.coverage,
    package: report.control?.package ?? null,
    version: report.control?.version?.raw ?? null,
    architecture: report.control?.architecture ?? null,
    relationship_group_count:
      report.control === null
        ? 0
        : relationshipGroupCount(report.control.relationships),
    maintainer_script_count: report.control?.maintainer_scripts.length ?? 0,
    data_entry_count: report.data_entries.length,
    issue_count: report.issues.length,
    limitation_count: report.limitations.length,
  };
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    summary,
    summary.data_entry_count,
  );
  return ok({
    ...viewParentIdentity(parent, "inspect_deb_package"),
    artifact,
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns: [],
    ...fields,
  });
};
