import { artifactSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { vsixPackageSchema } from "../vsix/vsixPackage.js";
import { createSummaryTextBound } from "./analysisViewText.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { boundedViewLimitationsSteps } from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { readVsixSummarySource } from "./vsixPackageSummarySource.js";

const SUMMARY_TEXT_UNITS = 200;
const SUMMARY_DESCRIPTION_UNITS = 400;

export const vsixPackageSummarySchema = vsixPackageSchema
  .pick({
    artifact: true,
    vsix_identity: true,
    package_identity: true,
    identity_disagreements: true,
    engine: true,
    target_platform: true,
    entry_points: true,
    signatures: true,
    vsixmanifest: true,
    package_json: true,
    coverage: true,
  })
  .extend({
    text_truncated: z.boolean(),
    activation_event_count: z.int().nonnegative(),
    eager_activation_event_count: z.int().nonnegative(),
    contribute_key_count: z.int().nonnegative(),
    command_count: z.int().nonnegative(),
    content_count: z.int().nonnegative(),
    interesting_member_count: z.int().nonnegative(),
    limitation_count: z.int().nonnegative(),
  });

export function* projectVsixPackageViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "VS Code extension package Evidence supports the summary view.",
    );
  const parsed = yield* readVsixSummarySource(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const text = createSummaryTextBound(SUMMARY_TEXT_UNITS);
  const { vsix_identity, package_identity } = report;
  const boundEntryPoint = (entry: typeof report.entry_points.main) =>
    entry === null
      ? null
      : { path: text.clip(entry.path), present: entry.present };
  const disagreements: typeof report.identity_disagreements = [];
  for (const entry of report.identity_disagreements) {
    if (disagreements.length > 0 && disagreements.length % 64 === 0) yield;
    disagreements.push({
      field: text.clip(entry.field),
      vsixmanifest: text.clip(entry.vsixmanifest),
      package_json: text.clip(entry.package_json),
    });
  }
  const summary = {
    artifact: report.artifact,
    vsix_identity: vsix_identity && {
      id: text.clip(vsix_identity.id),
      version: text.clip(vsix_identity.version),
      publisher: text.clip(vsix_identity.publisher),
      target_platform: text.clip(vsix_identity.target_platform),
      display_name: text.clip(vsix_identity.display_name),
      description: text.clip(
        vsix_identity.description,
        SUMMARY_DESCRIPTION_UNITS,
      ),
    },
    package_identity: package_identity && {
      name: text.clip(package_identity.name),
      publisher: text.clip(package_identity.publisher),
      version: text.clip(package_identity.version),
    },
    identity_disagreements: disagreements,
    engine: {
      vsixmanifest: text.clip(report.engine.vsixmanifest),
      package_json: text.clip(report.engine.package_json),
      disagreement: report.engine.disagreement,
    },
    target_platform: text.clip(report.target_platform),
    entry_points: {
      main: boundEntryPoint(report.entry_points.main),
      browser: boundEntryPoint(report.entry_points.browser),
    },
    signatures: report.signatures,
    vsixmanifest: report.vsixmanifest,
    package_json: report.package_json,
    coverage: report.coverage,
    text_truncated: text.truncated,
    activation_event_count: report.activation_event_count,
    eager_activation_event_count: report.eager_activation_event_count,
    contribute_key_count: report.contribute_key_count,
    command_count: report.command_count,
    content_count: report.content_count,
    interesting_member_count: report.interesting_member_count,
    limitation_count: report.limitations.length,
  };
  const limitations = yield* boundedViewLimitationsSteps(
    parent,
    report.limitations,
    summary.text_truncated
      ? [
          `One or more summary text fields were truncated to fit the summary view; inspect parent Evidence ${parent.evidenceId} for complete values.`,
        ]
      : [],
  );
  const result = artifactSummaryView(parent, view, {
    operation: "inspect_vsix_package",
    summary,
    examined: summary.content_count,
    limitations,
  });
  yield;
  return result;
}

export const projectVsixPackageView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectVsixPackageViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
