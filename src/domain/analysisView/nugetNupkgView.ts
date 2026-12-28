import { artifactSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { nugetNupkgSchema, type NugetNupkg } from "../nuget/nupkg.js";
import {
  createReportArrayReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";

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

const readNupkg = createReportArrayReader<"dependency_groups", NugetNupkg>({
  schema: nugetNupkgSchema,
  header: nugetNupkgSchema.extend({ dependency_groups: z.unknown() }),
  field: "dependency_groups",
  row: nugetNupkgSchema.shape.dependency_groups.element,
});

const GROUPS_PER_CHECKPOINT = 128;

function* projectNugetNupkgViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "NuGet package Evidence supports the summary view.",
    );
  const parsed = yield* readNupkg(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  let dependencyCount = 0;
  let visited = 0;
  for (const group of report.dependency_groups.values()) {
    dependencyCount += group.dependencies.length;
    if (++visited % GROUPS_PER_CHECKPOINT === 0) yield;
  }
  if (visited % GROUPS_PER_CHECKPOINT !== 0) yield;
  const summary = {
    artifact: report.artifact,
    identity: report.identity,
    license: report.license,
    repository: report.repository,
    nuspec: report.nuspec,
    coverage: report.coverage,
    dependency_group_count: report.dependency_groups.length,
    dependency_count: dependencyCount,
    content_count: report.contents.length,
    limitation_count: report.limitations.length,
  };
  return artifactSummaryView(parent, view, {
    operation: "inspect_nuget_nupkg",
    summary,
    examined: summary.content_count,
    reportLimitations: report.limitations,
  });
}

export const projectNugetNupkgView = Object.assign(
  (parent: AnalysisViewParent, view: AdmittedView) => {
    const steps = projectNugetNupkgViewSteps(parent, view);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  },
  { steps: projectNugetNupkgViewSteps },
);
