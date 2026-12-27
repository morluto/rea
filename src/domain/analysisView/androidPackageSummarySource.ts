import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import { androidResultSchemas } from "../android/androidAnalysis.js";
import {
  androidIntentFilterSchema,
  androidManifestComponentSchema,
  androidManifestComponentsSchema,
  type AndroidManifestComponent,
} from "../android/androidManifestComponents.js";
import {
  checkRowsSteps,
  checkValueAtPath,
  createCollectionCheckpoint,
} from "../zodCollectionSteps.js";
import { createReportStepsReader } from "./analysisViewParent.js";

const packageSchema = androidResultSchemas.inspect_android_package;
const booleanCountsSchema = z.strictObject({
  true: z.int().nonnegative(),
  false: z.int().nonnegative(),
  unknown: z.int().nonnegative(),
});
export const androidComponentSummarySchema = z.strictObject({
  matching_components: z.int().nonnegative(),
  by_kind: z.strictObject({
    activity: z.int().nonnegative(),
    "activity-alias": z.int().nonnegative(),
    service: z.int().nonnegative(),
    receiver: z.int().nonnegative(),
    provider: z.int().nonnegative(),
  }),
  exported_declarations: booleanCountsSchema,
  exported_defaults: booleanCountsSchema,
  declaration_coverage: z.strictObject({
    complete: z.int().nonnegative(),
    partial: z.int().nonnegative(),
  }),
});

export const androidPackageSummarySchema = packageSchema.extend({
  manifest: packageSchema.shape.manifest.omit({ text: true }).extend({
    text_code_units: z.int().nonnegative(),
    text_included: z.literal(false),
  }),
  components: androidManifestComponentsSchema
    .omit({ items: true })
    .extend(androidComponentSummarySchema.shape)
    .describe(
      "Component counts; page declarations with view facet components, or count a filtered set with component-summary",
    ),
});

const booleanCountKey = (value: boolean | null) =>
  value === null ? "unknown" : value ? "true" : "false";

type CountedComponent = Pick<
  AndroidManifestComponent,
  "kind" | "exported" | "exported_default" | "declaration_coverage"
>;

export const createAndroidComponentCounter = () => {
  const counts: z.output<typeof androidComponentSummarySchema> = {
    matching_components: 0,
    by_kind: {
      activity: 0,
      "activity-alias": 0,
      service: 0,
      receiver: 0,
      provider: 0,
    },
    exported_declarations: { true: 0, false: 0, unknown: 0 },
    exported_defaults: { true: 0, false: 0, unknown: 0 },
    declaration_coverage: { complete: 0, partial: 0 },
  };
  return {
    counts,
    add(row: CountedComponent) {
      counts.matching_components++;
      counts.by_kind[row.kind]++;
      counts.exported_declarations[booleanCountKey(row.exported)]++;
      counts.exported_defaults[booleanCountKey(row.exported_default)]++;
      counts.declaration_coverage[row.declaration_coverage]++;
    },
  };
};

const unparsed = z.unknown().optional();
const { permissions } = packageSchema.shape;
const { items, limitations } = androidManifestComponentsSchema.shape;
const reportHeader = packageSchema.extend({
  permissions: unparsed,
  components: androidManifestComponentsSchema.extend({
    items: unparsed,
    limitations: unparsed,
  }),
});
const componentFields = androidManifestComponentSchema.shape;
const componentHeader = androidManifestComponentSchema.extend({
  actions: unparsed,
  categories: unparsed,
  authorities: unparsed,
  intent_filters: unparsed,
  meta_data: unparsed,
});
const filterFields = androidIntentFilterSchema.shape;
const filterHeader = androidIntentFilterSchema.extend({
  actions: unparsed,
  categories: unparsed,
  data: unparsed,
});

type Path = readonly PropertyKey[];
type CheckRow = NonNullable<Parameters<typeof checkRowsSteps>[4]>;

export const readAndroidPackageSummary = createReportStepsReader<
  z.output<typeof androidPackageSummarySchema>
>(function* (source) {
  const issues: z.core.$ZodIssue[] = [];
  const report = checkValueAtPath(reportHeader, source, [], issues);
  if (!isRecord(source))
    return { success: false, error: new z.ZodError(issues) };
  const checkpoint = createCollectionCheckpoint();
  const check = (
    schema: z.ZodArray<z.ZodType>,
    value: unknown,
    path: Path,
    checkRow?: CheckRow,
  ) => checkRowsSteps(schema, value, path, issues, checkRow, checkpoint);
  function* readStrings(
    schema: z.ZodArray<z.ZodString>,
    value: unknown,
    path: Path,
  ): Generator<void, string[]> {
    const rows: string[] = [];
    yield* check(schema, value, path, (row, rowPath) => {
      const text = checkValueAtPath(schema.element, row, rowPath, issues);
      if (text !== undefined) rows.push(text);
    });
    return rows;
  }

  function* checkFilter(value: unknown, path: Path): Generator<void> {
    checkValueAtPath(filterHeader, value, path, issues);
    if (!isRecord(value)) return;
    for (const field of ["actions", "categories", "data"] as const)
      yield* check(filterFields[field], value[field], [...path, field]);
  }

  const counter = createAndroidComponentCounter();
  const permissionNames = yield* readStrings(permissions, source.permissions, [
    "permissions",
  ]);
  function* checkComponent(value: unknown, path: Path): Generator<void> {
    const row = checkValueAtPath(componentHeader, value, path, issues);
    if (!isRecord(value)) return;
    for (const field of ["actions", "categories", "meta_data"] as const)
      yield* check(componentFields[field], value[field], [...path, field]);
    if (value.authorities !== null)
      yield* check(componentFields.authorities.unwrap(), value.authorities, [
        ...path,
        "authorities",
      ]);
    yield* check(
      componentFields.intent_filters,
      value.intent_filters,
      [...path, "intent_filters"],
      checkFilter,
    );
    if (row !== undefined) counter.add(row);
  }
  const declarationInventory = source.components;
  let componentLimitations: string[] = [];
  if (isRecord(declarationInventory)) {
    yield* check(
      items,
      declarationInventory.items,
      ["components", "items"],
      checkComponent,
    );
    componentLimitations = yield* readStrings(
      limitations,
      declarationInventory.limitations,
      ["components", "limitations"],
    );
  }
  if (report === undefined || issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  const { text, ...manifest } = report.manifest;
  return {
    success: true,
    data: {
      ...report,
      permissions: permissionNames,
      manifest: {
        ...manifest,
        text_code_units: text.length,
        text_included: false,
      },
      components: {
        status: report.components.status,
        limitations: componentLimitations,
        ...counter.counts,
      },
    },
  };
});
