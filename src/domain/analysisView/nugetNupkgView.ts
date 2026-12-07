import { artifactSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { nugetNupkgSchema } from "../nuget/nupkg.js";
import type { AdmittedView } from "./analysisViewShape.js";
import {
  createSummaryReportReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";

/** Package identity and counts; member rows and dependencies stay in the complete parent. */
export const nugetNupkgSummarySchema = nugetNupkgSchema
  .pick({
    artifact: true,
    identity: true,
    license: true,
    repository: true,
    nuspec: true,
    coverage: true,
  })
  .extend({
    dependency_group_count: z.int().nonnegative(),
    dependency_count: z.int().nonnegative(),
    content_count: z.int().nonnegative(),
    limitation_count: z.int().nonnegative(),
  });

const readReport = createSummaryReportReader(
  nugetNupkgSchema,
  "NuGet package Evidence supports the summary view.",
);

/** Summarize retained NuGet package facts without reopening the .nupkg. */
export const projectNugetNupkgView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const parsed = readReport(parent, admitted);
  if (!parsed.ok) return parsed;
  const { view, report } = parsed.value;
  const summary = {
    artifact: report.artifact,
    identity: report.identity,
    license: report.license,
    repository: report.repository,
    nuspec: report.nuspec,
    coverage: report.coverage,
    dependency_group_count: report.dependency_groups.length,
    dependency_count: report.dependency_groups.reduce(
      (total, group) => total + group.dependencies.length,
      0,
    ),
    content_count: report.contents.length,
    limitation_count: report.limitations.length,
  };
  return artifactSummaryView(parent, view, {
    operation: "inspect_nuget_nupkg",
    summary,
    examined: summary.content_count,
    reportLimitations: report.limitations,
  });
};
