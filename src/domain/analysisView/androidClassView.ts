import { completeSummaryView, subjectContext } from "./analysisViewBase.js";
import { z } from "zod";

import { androidResultSchemas } from "../android/androidAnalysis.js";
import { androidClassViewRequestSchema } from "../android/androidClassQuery.js";
import { boundedList } from "../boundedList.js";
import type { JsonValue } from "../jsonValue.js";
import { ok } from "../result.js";
import { nameFilter } from "./namePrefixFilter.js";
import {
  ANALYSIS_VIEW_PAGE_BYTES as PAGE_BYTES,
  analysisViewPageTooLarge,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { viewPageBytesWithDigest } from "./analysisViewPageBudget.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import { byteBoundedItemsPage } from "./analysisViewCoverage.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
  type ByteBoundedPageOwner,
} from "./byteBoundedViewRows.js";

export const INSPECT_ANDROID_CLASS_OPERATION = "inspect_android_class" as const;

const classSchema = androidResultSchemas.inspect_android_class;
type AndroidClass = z.output<typeof classSchema>;
type ClassView = z.output<typeof androidClassViewRequestSchema>;
const shape = classSchema.shape;
const mappingSchema = shape.mapping.unwrap();

const SUMMARY_OVERLOADED_NAMES = 64;

const count = z.int().nonnegative();

export const androidClassSummarySchema = z.strictObject({
  engine: shape.engine,
  class_name: shape.class_name,
  superclass: shape.superclass,
  interfaces: shape.interfaces,
  counts: z.strictObject({
    methods: count,
    constructors: count,
    overloaded_method_names: count,
    fields: count,
    static_values: count,
    inner_classes: count,
  }),
  overloaded_methods: z
    .strictObject({
      items: z.array(z.strictObject({ name: z.string(), overloads: count })),
      omitted: count,
    })
    .describe(
      `Method names declared more than once, most overloads first, at most ${String(SUMMARY_OVERLOADED_NAMES)}; omitted counts the rest`,
    ),
  mapping: mappingSchema
    .omit({ symbols: true })
    .extend({ symbols: count })
    .exactOptional()
    .describe(
      "The caller-selected mapping's identity and record counts; page its symbols with facet mapping-symbols",
    ),
});

export const androidClassMethodRowSchema = shape.methods.element.extend({
  index: count,
});
export const androidClassFieldRowSchema = shape.fields.element.extend({
  index: count,
});
export const androidClassMappingSymbolRowSchema =
  mappingSchema.shape.symbols.element;

const readClass = createAnalysisViewResultReader(classSchema);

const summarize = (
  value: AndroidClass,
): z.output<typeof androidClassSummarySchema> => {
  const overloads = new Map<string, number>();
  let constructors = 0;
  let staticValues = 0;
  for (const field of value.fields)
    if (field.dex_static_value !== null) staticValues++;
  for (const method of value.methods) {
    overloads.set(method.name, (overloads.get(method.name) ?? 0) + 1);
    if (method.is_constructor) constructors++;
  }
  const overloaded = [...overloads]
    .filter(([, n]) => n > 1)
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0));
  const { mapping } = value;
  const listed = boundedList(overloaded, SUMMARY_OVERLOADED_NAMES);
  return {
    engine: value.engine,
    class_name: value.class_name,
    ...(value.superclass === undefined ? {} : { superclass: value.superclass }),
    ...(value.interfaces === undefined ? {} : { interfaces: value.interfaces }),
    counts: {
      methods: value.methods.length,
      constructors,
      overloaded_method_names: overloaded.length,
      fields: value.fields.length,
      static_values: staticValues,
      inner_classes: value.inner_classes.length,
    },
    overloaded_methods: {
      items: listed.items.map(([name, n]) => ({ name, overloads: n })),
      omitted: listed.omitted,
    },
    ...(mapping === undefined
      ? {}
      : {
          mapping: (({ symbols, ...facts }) => ({
            ...facts,
            symbols: symbols.length,
          }))(mapping),
        }),
  };
};

const selectMemberPage = <View extends ClassView, Source, Row>(
  rows: readonly Source[],
  view: View,
  owner: ByteBoundedPageOwner,
  project: (row: Source, index: number) => Row,
  matches?: (row: Source) => boolean,
) => {
  const selection = { matches, project };
  const selected = selectByteBoundedViewRows(rows, view, selection, owner);
  if (!selected.ok) return selected;
  return ok(byteBoundedItemsPage({ view }, selected.value));
};

const selectNamedMemberPage = <
  View extends Extract<ClassView, { facet: "methods" | "fields" }>,
  Row extends { readonly name: string },
>(
  rows: readonly Row[],
  view: View,
  owner: ByteBoundedPageOwner,
  flag: boolean | undefined,
  readFlag: (row: Row) => boolean,
) => {
  const name = nameFilter(view.names, view.name_prefixes);
  const matches =
    name === undefined && flag === undefined
      ? undefined
      : (row: Row) =>
          (name === undefined || name(row.name)) &&
          (flag === undefined || readFlag(row) === flag);
  const project = (row: Row, index: number) => ({ ...row, index });
  return selectMemberPage(rows, view, owner, project, matches);
};

const selectMembers = (
  value: AndroidClass,
  view: ClassView,
  owner: ByteBoundedPageOwner,
) => {
  switch (view.facet) {
    case "methods":
      return selectNamedMemberPage(
        value.methods,
        view,
        owner,
        view.constructors,
        (row) => row.is_constructor,
      );
    case "fields":
      return selectNamedMemberPage(
        value.fields,
        view,
        owner,
        view.static_values,
        (row) => row.dex_static_value !== null,
      );
    case "inner-classes":
      return selectMemberPage(value.inner_classes, view, owner, (row) => row);
    case "mapping-symbols":
      if (value.mapping === undefined)
        return invalidAnalysisView(
          "This inspection selected no mapping; pass mapping_path to inspect_android_class first.",
          "facet",
        );
      return selectMemberPage(value.mapping.symbols, view, owner, (row) => row);
  }
};

export const projectAndroidClassView = (
  parent: AnalysisViewParent,
  request: AdmittedView,
) => {
  const admitted = ownedView<SummaryAnalysisView | ClassView>(
    request,
    "summary",
    "android-class",
  );
  if (admitted === undefined)
    return invalidAnalysisView(
      "Select an android-class or summary view.",
      "kind",
    );
  const parsed = readClass(parent);
  if (!parsed.ok) return parsed;
  const artifactContext = subjectContext(
    parent,
    INSPECT_ANDROID_CLASS_OPERATION,
    "Android class views require the recorded APK subject identity.",
  );
  if (!artifactContext.ok) return artifactContext;
  const value = parsed.value;
  const shared = {
    ...artifactContext.value,
    unknowns: [
      "Static class and method analysis does not establish runtime behavior or APK authenticity.",
    ],
  };
  if (admitted.kind === "summary") {
    const summary = completeSummaryView(shared, admitted, summarize(value));
    return summary.ok &&
      viewPageBytesWithDigest(summary.value as JsonValue) > PAGE_BYTES
      ? analysisViewPageTooLarge(
          parent.evidenceId,
          "The complete Android class summary exceeds the analysis-view byte budget. Read complete parent Evidence.",
          { narrowing: "Select complete detail." },
        )
      : summary;
  }
  const view = admitted;
  const context = {
    ...shared,
    kind: "android-class" as const,
    view,
    class_name: value.class_name,
  };
  const page = selectMembers(
    value,
    view,
    byteBoundedItemsPageOwner(parent.evidenceId, view.facet, context),
  );
  return page.ok ? ok({ ...context, ...page.value }) : page;
};
