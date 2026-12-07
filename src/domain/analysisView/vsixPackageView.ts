import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { vsixPackageSchema } from "../vsix/vsixPackage.js";
import { ok } from "../result.js";
import { createSummaryTextBound } from "./analysisViewText.js";
import type { AdmittedView } from "./analysisViewShape.js";
import {
  createSummaryReportReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";

/** UTF-16 code-unit caps for summary text fields so summaries stay within the 32 KiB agent budget. */
const SUMMARY_TEXT_UNITS = 200;
const SUMMARY_DESCRIPTION_UNITS = 400;

/** Package identity and counts; member rows and full text stay in the complete parent. */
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

const readReport = createSummaryReportReader(
  vsixPackageSchema,
  "VS Code extension package Evidence supports the summary view.",
);

/** Summarize retained VS Code extension package facts without reopening the .vsix. */
export const projectVsixPackageView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const parsed = readReport(parent, admitted);
  if (!parsed.ok) return parsed;
  const { view, report } = parsed.value;
  const text = createSummaryTextBound(SUMMARY_TEXT_UNITS);
  const summaryVsixIdentity =
    report.vsix_identity === null
      ? null
      : {
          id: text.clip(report.vsix_identity.id),
          version: text.clip(report.vsix_identity.version),
          publisher: text.clip(report.vsix_identity.publisher),
          target_platform: text.clip(report.vsix_identity.target_platform),
          display_name: text.clip(report.vsix_identity.display_name),
          description: text.clip(
            report.vsix_identity.description,
            SUMMARY_DESCRIPTION_UNITS,
          ),
        };
  const summaryPackageIdentity =
    report.package_identity === null
      ? null
      : {
          name: text.clip(report.package_identity.name),
          publisher: text.clip(report.package_identity.publisher),
          version: text.clip(report.package_identity.version),
        };
  const summaryIdentityDisagreements = report.identity_disagreements.map(
    (entry) => ({
      field: text.clip(entry.field),
      vsixmanifest: text.clip(entry.vsixmanifest),
      package_json: text.clip(entry.package_json),
    }),
  );
  const summaryEngine = {
    vsixmanifest: text.clip(report.engine.vsixmanifest),
    package_json: text.clip(report.engine.package_json),
    disagreement: report.engine.disagreement,
  };
  const summaryTargetPlatform = text.clip(report.target_platform);
  const boundEntryPoint = (entry: typeof report.entry_points.main) =>
    entry === null
      ? null
      : { path: text.clip(entry.path), present: entry.present };
  const summaryEntryPoints = {
    main: boundEntryPoint(report.entry_points.main),
    browser: boundEntryPoint(report.entry_points.browser),
  };
  let eagerActivationEventCount = 0;
  for (const event of report.activation_events) {
    if (event.eager) eagerActivationEventCount++;
  }
  const requiredLimitations = text.truncated
    ? [
        `One or more summary text fields were truncated to fit the summary view; inspect parent Evidence ${parent.evidenceId} for complete values.`,
      ]
    : [];
  const summary = {
    artifact: report.artifact,
    vsix_identity: summaryVsixIdentity,
    package_identity: summaryPackageIdentity,
    identity_disagreements: summaryIdentityDisagreements,
    engine: summaryEngine,
    target_platform: summaryTargetPlatform,
    entry_points: summaryEntryPoints,
    signatures: report.signatures,
    vsixmanifest: report.vsixmanifest,
    package_json: report.package_json,
    coverage: report.coverage,
    text_truncated: text.truncated,
    activation_event_count: report.activation_events.length,
    eager_activation_event_count: eagerActivationEventCount,
    contribute_key_count: report.contributes.keys.length,
    command_count: report.contributes.commands_total,
    content_count: report.contents.length,
    interesting_member_count: report.interesting_members.length,
    limitation_count: report.limitations.length,
  };
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    summary,
    summary.content_count,
  );
  return ok({
    ...viewParentIdentity(parent, "inspect_vsix_package"),
    artifact,
    limitations: boundedViewLimitations(
      parent,
      report.limitations,
      requiredLimitations,
    ),
    unknowns: [],
    ...fields,
  });
};
