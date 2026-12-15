import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { rokuPackageSchema } from "../roku/rokuPackage.js";
import { ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { boundedList } from "../boundedList.js";

/** UTF-16 code-unit cap for summary text fields so summaries stay within the 32 KiB agent budget. */
const SUMMARY_TEXT_UNITS = 200;
/** Entry points and resolutions listed in the summary. */
const SUMMARY_LIST_CAP = 16;

/** Manifest identity and counts; component, source and member rows stay in the complete parent. */
export const rokuPackageSummarySchema = rokuPackageSchema
  .pick({
    artifact: true,
    manifest: true,
    entry_points: true,
    member_kind_counts: true,
    duplicate_component_names: true,
    coverage: true,
  })
  .extend({
    identity: z
      .strictObject({
        title: z.string().min(1).nullable(),
        version: z.string().min(1).nullable(),
        ui_resolutions: z.array(z.string().min(1)),
      })
      .nullable(),
    text_truncated: z.boolean(),
    lists_truncated: z.boolean(),
    manifest_entry_count: z.int().nonnegative(),
    component_count: z.int().nonnegative(),
    extends_cycle_count: z.int().nonnegative(),
    source_file_count: z.int().nonnegative(),
    function_count: z.int().nonnegative(),
    observe_field_count: z.int().nonnegative(),
    network_use_count: z.int().nonnegative(),
    content_count: z.int().nonnegative(),
    unparsed_member_count: z.int().nonnegative(),
    limitation_count: z.int().nonnegative(),
  });

const readReport = createAnalysisViewResultReader(rokuPackageSchema);

/** Summarize retained Roku package facts without reopening the ZIP. */
export const projectRokuPackageView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Roku developer package Evidence supports the summary view.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  let textTruncated = false;
  let listsTruncated = false;
  const boundText = (value: string): string => {
    if (value.length <= SUMMARY_TEXT_UNITS) return value;
    textTruncated = true;
    const last = value.charCodeAt(SUMMARY_TEXT_UNITS - 1);
    const end =
      last >= 0xd800 && last <= 0xdbff
        ? SUMMARY_TEXT_UNITS - 1
        : SUMMARY_TEXT_UNITS;
    return value.slice(0, end);
  };
  const cap = <T>(values: readonly T[]): T[] => {
    const bounded = boundedList(values, SUMMARY_LIST_CAP);
    if (bounded.omitted > 0) listsTruncated = true;
    return [...bounded.items];
  };
  const identity =
    report.identity === null
      ? null
      : {
          title:
            report.identity.title === null
              ? null
              : boundText(report.identity.title),
          version:
            report.identity.version === null
              ? null
              : boundText(report.identity.version),
          ui_resolutions: cap(report.identity.ui_resolutions).map(boundText),
        };
  const entryPoints = cap(report.entry_points).map((entry) => ({
    ...entry,
    name: boundText(entry.name),
    path: boundText(entry.path),
  }));
  const duplicateNames = cap(report.duplicate_component_names).map(boundText);
  let functions = 0;
  let observeFields = 0;
  let networkUses = 0;
  for (const file of report.source_files) {
    functions += file.functions.length;
    observeFields += file.observe_field.length;
    networkUses += file.network_uses.length;
  }
  const requiredLimitations = [
    ...(textTruncated
      ? [
          `One or more summary text fields were truncated to fit the summary view; inspect parent Evidence ${parent.evidenceId} for complete values.`,
        ]
      : []),
    ...(listsTruncated
      ? [
          `Summary lists keep their first ${String(SUMMARY_LIST_CAP)} items; inspect parent Evidence ${parent.evidenceId} for the rest.`,
        ]
      : []),
  ];
  const summary = {
    artifact: report.artifact,
    manifest: report.manifest,
    identity,
    entry_points: entryPoints,
    member_kind_counts: report.member_kind_counts,
    duplicate_component_names: duplicateNames,
    coverage: report.coverage,
    text_truncated: textTruncated,
    lists_truncated: listsTruncated,
    manifest_entry_count: report.manifest_entries.length,
    component_count: report.components.length,
    extends_cycle_count: report.extends_cycles.length,
    source_file_count: report.source_files.length,
    function_count: functions,
    observe_field_count: observeFields,
    network_use_count: networkUses,
    content_count: report.contents.length,
    unparsed_member_count: report.unparsed_members.length,
    limitation_count: report.limitations.length,
  };
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    summary,
    summary.content_count,
  );
  return ok({
    ...viewParentIdentity(parent, "inspect_roku_package"),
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
