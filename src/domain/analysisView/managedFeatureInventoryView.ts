import { artifactSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { managedFeatureInventorySchema } from "../managed/managedFeatureInventory.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";
import { createSummaryTextBound, omissionNotice } from "./analysisViewText.js";
import { boundedList } from "../boundedList.js";

const SUMMARY_ENUMS = 48;
const SUMMARY_ARGUMENT_GROUPS = 32;
const SUMMARY_GUIDS = 16;
const SUMMARY_TEXT_UNITS = 200;

interface EnumArgumentGroup {
  readonly defined_here: boolean;
  sites: number;
}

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

export const projectManagedFeatureInventoryView = createSummaryReportProjector(
  managedFeatureInventorySchema,
  "Managed feature inventory Evidence supports the summary view.",
  (parent, view, report) => {
    const text = createSummaryTextBound(SUMMARY_TEXT_UNITS);
    const enums = boundedList(
      [...report.enums].sort(
        (left, right) =>
          Number(right.kind_name) - Number(left.kind_name) ||
          right.argument_sites - left.argument_sites,
      ),
      SUMMARY_ENUMS,
    );
    const groups = new Map<string, EnumArgumentGroup>();
    for (const argument of report.enum_arguments) {
      const group = groups.get(argument.enum);
      if (group === undefined)
        groups.set(argument.enum, {
          defined_here: argument.defined_here,
          sites: 1,
        });
      else group.sites += 1;
    }
    const items: [string, EnumArgumentGroup][] = [];
    groups.forEach((group, name) => {
      const last = items[SUMMARY_ARGUMENT_GROUPS - 1];
      if (last !== undefined && last[1].sites >= group.sites) return;
      let position = items.length;
      while (position > 0 && items[position - 1]![1].sites < group.sites)
        position -= 1;
      items.splice(position, 0, [name, group]);
      if (items.length > SUMMARY_ARGUMENT_GROUPS) items.pop();
    });
    const ranked = { items, omitted: groups.size - items.length };
    const values = new Map(
      ranked.items.map(([name]) => [name, new Set<string>()]),
    );
    for (const argument of report.enum_arguments)
      values.get(argument.enum)?.add(argument.value);
    const guids = boundedList(report.guid_literals, SUMMARY_GUIDS);
    const summary = {
      artifact: report.artifact,
      coverage: report.coverage,
      enums: enums.items.map((entry) => ({
        type: text.clip(entry.type),
        kind_name: entry.kind_name,
        member_count: entry.members.length,
        argument_sites: entry.argument_sites,
      })),
      enum_count: report.enums.length,
      enum_argument_groups: ranked.items.map(([name, group]) => ({
        enum: text.clip(name),
        defined_here: group.defined_here,
        sites: group.sites,
        distinct_values: values.get(name)!.size,
      })),
      enum_argument_group_count: groups.size,
      enum_argument_count: report.enum_arguments.length,
      guid_literals: guids.items.map(({ value, method }) => ({
        value,
        method: text.clip(method),
      })),
      guid_literal_count: report.guid_literals.length,
      text_truncated: text.truncated,
      limitation_count: report.limitations.length,
    };
    const { evidenceId } = parent;
    const required = [
      ...omissionNotice(enums, "enums", evidenceId),
      ...omissionNotice(ranked, "enum argument groups", evidenceId),
      ...omissionNotice(guids, "GUID literals", evidenceId),
      ...text.truncationNotice(evidenceId),
    ];
    return artifactSummaryView(parent, view, {
      operation: "inventory_managed_features",
      summary,
      examined: summary.enum_count,
      reportLimitations: report.limitations,
      requiredLimitations: required,
    });
  },
);
