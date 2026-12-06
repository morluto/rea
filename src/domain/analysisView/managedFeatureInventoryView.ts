import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { managedFeatureInventorySchema } from "../managed/managedFeatureInventory.js";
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

/** Enums listed in the summary, kind-named first; the rest stay in the complete parent. */
const SUMMARY_ENUMS = 48;
/** Enum argument groups listed, most sites first. */
const SUMMARY_ARGUMENT_GROUPS = 32;
/** GUID literals listed. */
const SUMMARY_GUIDS = 16;
/** UTF-16 code-unit cap for summary names so summaries stay within the agent budget. */
const SUMMARY_TEXT_UNITS = 200;

const count = z.int().nonnegative();

/** Per-enum and per-group counts; members and sites stay in the complete parent. */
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
      /** Enum arguments grouped by the parameter's enum type. */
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

const readReport = createAnalysisViewResultReader(
  managedFeatureInventorySchema,
);

/** Summarize a retained feature inventory without reading the assembly again. */
export const projectManagedFeatureInventoryView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Managed feature inventory Evidence supports the summary view.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  let textTruncated = false;
  const bound = (value: string): string => {
    if (value.length <= SUMMARY_TEXT_UNITS) return value;
    textTruncated = true;
    const last = value.charCodeAt(SUMMARY_TEXT_UNITS - 1);
    return value.slice(
      0,
      last >= 0xd800 && last <= 0xdbff
        ? SUMMARY_TEXT_UNITS - 1
        : SUMMARY_TEXT_UNITS,
    );
  };
  // Kind-named enums first, then by argument sites; the sort is stable.
  const enums = boundedList(
    [...report.enums].sort(
      (left, right) =>
        Number(right.kind_name) - Number(left.kind_name) ||
        right.argument_sites - left.argument_sites,
    ),
    SUMMARY_ENUMS,
  );
  const groups = new Map<
    string,
    { defined_here: boolean; sites: number; values: Set<string> }
  >();
  for (const argument of report.enum_arguments) {
    const group = groups.get(argument.enum) ?? {
      defined_here: argument.defined_here,
      sites: 0,
      values: new Set<string>(),
    };
    group.sites += 1;
    group.values.add(argument.value);
    groups.set(argument.enum, group);
  }
  const ranked = boundedList(
    [...groups].sort(([, left], [, right]) => right.sites - left.sites),
    SUMMARY_ARGUMENT_GROUPS,
  );
  const guids = boundedList(report.guid_literals, SUMMARY_GUIDS);
  const summary = {
    artifact: report.artifact,
    coverage: report.coverage,
    enums: enums.items.map((entry) => ({
      type: bound(entry.type),
      kind_name: entry.kind_name,
      member_count: entry.members.length,
      argument_sites: entry.argument_sites,
    })),
    enum_count: report.enums.length,
    enum_argument_groups: ranked.items.map(([name, group]) => ({
      enum: bound(name),
      defined_here: group.defined_here,
      sites: group.sites,
      distinct_values: group.values.size,
    })),
    enum_argument_group_count: groups.size,
    enum_argument_count: report.enum_arguments.length,
    guid_literals: guids.items.map(({ value, method }) => ({
      value,
      method: bound(method),
    })),
    guid_literal_count: report.guid_literals.length,
    text_truncated: textTruncated,
    limitation_count: report.limitations.length,
  };
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    summary,
    summary.enum_count,
  );
  const omitted = (listed: number, total: number, what: string) =>
    listed < total
      ? [
          `The summary lists ${String(listed)} of ${String(total)} ${what}; inspect parent Evidence ${parent.evidenceId} for the rest.`,
        ]
      : [];
  const required = [
    ...omitted(enums.items.length, report.enums.length, "enums"),
    ...omitted(ranked.items.length, groups.size, "enum argument groups"),
    ...omitted(
      guids.items.length,
      report.guid_literals.length,
      "GUID literals",
    ),
    ...(textTruncated
      ? [
          `A name was truncated to fit the summary view; inspect parent Evidence ${parent.evidenceId} for the complete value.`,
        ]
      : []),
  ];
  return ok({
    ...viewParentIdentity(parent, "inventory_managed_features"),
    artifact,
    limitations: boundedViewLimitations(parent, report.limitations, required),
    unknowns: [],
    ...fields,
  });
};
