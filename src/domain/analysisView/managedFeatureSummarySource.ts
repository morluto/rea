import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import {
  managedFeatureInventorySchema,
  type ManagedEnumArgument,
  type ManagedFeatureInventory,
} from "../managed/managedFeatureInventory.js";
import { createReportStepsReader } from "./analysisViewParent.js";

const SUMMARY_ENUMS = 48;
const SUMMARY_ARGUMENT_GROUPS = 32;
const SUMMARY_GUIDS = 16;
const ROWS_PER_CHECKPOINT = 64;

type Issues = z.core.$ZodIssue[];
type RowPath = readonly PropertyKey[];
type CheckRow = (value: unknown, path: RowPath) => Generator<void, void> | void;

type EnumRow = Pick<
  ManagedFeatureInventory["enums"][number],
  "type" | "kind_name" | "argument_sites"
> & { member_count: number };

interface ArgumentGroup {
  readonly enum: string;
  readonly defined_here: boolean;
  sites: number;
}

type SummarySource = Pick<
  ManagedFeatureInventory,
  "artifact" | "coverage" | "limitations"
> & {
  enums: EnumRow[];
  enum_count: number;
  enum_argument_groups: (ArgumentGroup & { distinct_values: number })[];
  enum_argument_group_count: number;
  enum_argument_count: number;
  guid_literals: Pick<
    ManagedFeatureInventory["guid_literals"][number],
    "value" | "method"
  >[];
  guid_literal_count: number;
};

const fields = managedFeatureInventorySchema.shape;
const enumHeader = fields.enums.element.extend({ members: z.unknown() });
const reportHeader = managedFeatureInventorySchema.extend({
  enums: z.unknown(),
  enum_arguments: z.unknown(),
  guid_literals: z.unknown(),
  limitations: z.unknown(),
});

const addIssues = (target: Issues, error: z.ZodError, path: RowPath): void => {
  for (const issue of error.issues)
    target.push({ ...issue, path: [...path, ...issue.path] });
};

function* checkRows(
  schema: z.ZodArray<z.ZodType>,
  value: unknown,
  path: RowPath,
  issues: Issues,
  checkRow?: CheckRow,
): Generator<void, number> {
  if (!Array.isArray(value)) {
    const parsed = schema.safeParse(value);
    if (!parsed.success) addIssues(issues, parsed.error, path);
    return 0;
  }
  let index = 0;
  for (const row of value) {
    if (index > 0 && index % ROWS_PER_CHECKPOINT === 0) yield;
    if (checkRow !== undefined) {
      const steps = checkRow(row, [...path, index]);
      if (steps !== undefined) yield* steps;
    } else {
      const parsed = schema.element.safeParse(row);
      if (!parsed.success) addIssues(issues, parsed.error, [...path, index]);
    }
    index++;
  }
  return index;
}

const keepRanked = <Row>(
  rows: Row[],
  row: Row,
  limit: number,
  compare: (left: Row, right: Row) => number,
): void => {
  const last = rows[limit - 1];
  if (last !== undefined && compare(row, last) >= 0) return;
  let position = rows.length;
  while (position > 0 && compare(row, rows[position - 1]!) < 0) position--;
  rows.splice(position, 0, row);
  if (rows.length > limit) rows.pop();
};

const compareEnums = (left: EnumRow, right: EnumRow): number =>
  Number(right.kind_name) - Number(left.kind_name) ||
  right.argument_sites - left.argument_sites;
const compareGroups = (left: ArgumentGroup, right: ArgumentGroup): number =>
  right.sites - left.sites;

export const readManagedFeatureSummary = createReportStepsReader<SummarySource>(
  function* (input) {
    const header = reportHeader.safeParse(input);
    if (!isRecord(input))
      return {
        success: false,
        error: new z.ZodError(header.success ? [] : header.error.issues),
      };
    const issues = header.success ? [] : [...header.error.issues];
    const enums: EnumRow[] = [];
    const enum_count = yield* checkRows(
      fields.enums,
      input.enums,
      ["enums"],
      issues,
      function* (value, path) {
        const parsed = enumHeader.safeParse(value);
        if (!parsed.success) addIssues(issues, parsed.error, path);
        if (!isRecord(value)) return;
        const member_count = yield* checkRows(
          fields.enums.element.shape.members,
          value.members,
          [...path, "members"],
          issues,
        );
        if (parsed.success) {
          const { type, kind_name, argument_sites } = parsed.data;
          keepRanked(
            enums,
            { type, kind_name, argument_sites, member_count },
            SUMMARY_ENUMS,
            compareEnums,
          );
        }
      },
    );
    const groupSizes = new Map<string, ArgumentGroup>();
    const enum_argument_count = yield* checkRows(
      fields.enum_arguments,
      input.enum_arguments,
      ["enum_arguments"],
      issues,
      (value, path) => {
        const parsed = fields.enum_arguments.element.safeParse(value);
        if (!parsed.success) {
          addIssues(issues, parsed.error, path);
          return;
        }
        const { enum: name, defined_here } = parsed.data;
        const group = groupSizes.get(name);
        if (group === undefined)
          groupSizes.set(name, { enum: name, defined_here, sites: 1 });
        else group.sites++;
      },
    );
    const guid_literals: SummarySource["guid_literals"] = [];
    const guid_literal_count = yield* checkRows(
      fields.guid_literals,
      input.guid_literals,
      ["guid_literals"],
      issues,
      (value, path) => {
        const parsed = fields.guid_literals.element.safeParse(value);
        if (!parsed.success) addIssues(issues, parsed.error, path);
        else if (guid_literals.length < SUMMARY_GUIDS) {
          const { value, method } = parsed.data;
          guid_literals.push({ value, method });
        }
      },
    );
    const limitations: string[] = [];
    yield* checkRows(
      fields.limitations,
      input.limitations,
      ["limitations"],
      issues,
      (value, path) => {
        const parsed = fields.limitations.element.safeParse(value);
        if (!parsed.success) addIssues(issues, parsed.error, path);
        else limitations.push(parsed.data);
      },
    );
    if (!header.success || issues.length > 0)
      return { success: false, error: new z.ZodError(issues) };

    const ranked: ArgumentGroup[] = [];
    let visited = 0;
    for (const group of groupSizes.values()) {
      if (visited++ % ROWS_PER_CHECKPOINT === 0) yield;
      keepRanked(ranked, group, SUMMARY_ARGUMENT_GROUPS, compareGroups);
    }
    const distinct = new Map(
      ranked.map((group) => [group.enum, new Set<string>()]),
    );
    visited = 0;
    for (const argument of input.enum_arguments as readonly ManagedEnumArgument[]) {
      if (visited++ % ROWS_PER_CHECKPOINT === 0) yield;
      distinct.get(argument.enum)?.add(argument.value);
    }

    return {
      success: true,
      data: {
        artifact: header.data.artifact,
        coverage: header.data.coverage,
        limitations,
        enums,
        enum_count,
        enum_argument_groups: ranked.map((group) => ({
          ...group,
          distinct_values: distinct.get(group.enum)!.size,
        })),
        enum_argument_group_count: groupSizes.size,
        enum_argument_count,
        guid_literals,
        guid_literal_count,
      },
    };
  },
);
