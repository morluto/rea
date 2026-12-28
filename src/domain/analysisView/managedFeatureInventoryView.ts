import { artifactSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { managedFeatureInventorySchema } from "../managed/managedFeatureInventory.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { createSummaryTextBound, omissionNotice } from "./analysisViewText.js";
import { readManagedFeatureSummary } from "./managedFeatureSummarySource.js";

const SUMMARY_TEXT_UNITS = 200;

const count = z.int().nonnegative();

export const managedFeatureInventorySummarySchema =
  managedFeatureInventorySchema
    .pick({ artifact: true, coverage: true })
    .extend({
      enums: z.array(
        z.strictObject({
          type: z.string(),
          kind_name: z.boolean(),
          member_count: count,
          argument_sites: count,
        }),
      ),
      enum_count: count,
      enum_argument_groups: z.array(
        z.strictObject({
          enum: z.string(),
          defined_here: z.boolean(),
          sites: count,
          distinct_values: count,
        }),
      ),
      enum_argument_group_count: count,
      enum_argument_count: count,
      guid_literals: z.array(
        z.strictObject({ value: z.string(), method: z.string() }),
      ),
      guid_literal_count: count,
      text_truncated: z.boolean(),
      limitation_count: count,
    });

export function* projectManagedFeatureInventoryViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Managed feature inventory Evidence supports the summary view.",
    );
  const parsed = yield* readManagedFeatureSummary(parent);
  if (!parsed.ok) return parsed;
  const { limitations, ...report } = parsed.value;
  const text = createSummaryTextBound(SUMMARY_TEXT_UNITS);
  const summary = {
    ...report,
    enums: report.enums.map((entry) => ({
      ...entry,
      type: text.clip(entry.type),
    })),
    enum_argument_groups: report.enum_argument_groups.map((group) => ({
      ...group,
      enum: text.clip(group.enum),
    })),
    guid_literals: report.guid_literals.map(({ value, method }) => ({
      value,
      method: text.clip(method),
    })),
    text_truncated: text.truncated,
    limitation_count: limitations.length,
  };
  const { evidenceId } = parent;
  const required = [
    ...omissionNotice(
      { items: report.enums, omitted: report.enum_count - report.enums.length },
      "enums",
      evidenceId,
    ),
    ...omissionNotice(
      {
        items: report.enum_argument_groups,
        omitted:
          report.enum_argument_group_count - report.enum_argument_groups.length,
      },
      "enum argument groups",
      evidenceId,
    ),
    ...omissionNotice(
      {
        items: report.guid_literals,
        omitted: report.guid_literal_count - report.guid_literals.length,
      },
      "GUID literals",
      evidenceId,
    ),
    ...text.truncationNotice(evidenceId),
  ];
  const result = artifactSummaryView(parent, view, {
    operation: "inventory_managed_features",
    summary,
    examined: summary.enum_count,
    reportLimitations: limitations,
    requiredLimitations: required,
  });
  yield;
  return result;
}

export const projectManagedFeatureInventoryView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectManagedFeatureInventoryViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
