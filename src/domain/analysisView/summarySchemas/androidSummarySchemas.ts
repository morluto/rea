import { z } from "zod";
import {
  androidJniViewItemsSchema,
  androidJniViewRequestSchema,
} from "../../android/androidJniQuery.js";
import {
  androidAppFunctionsSchema,
  androidAppFunctionsSummarySchema,
} from "../../android/androidAppFunctions.js";
import {
  androidAppFunctionsViewRequestSchema,
  androidComponentSummaryViewRequestSchema,
  androidComponentsViewRequestSchema,
  androidManifestViewRequestSchema,
} from "../../android/androidPackageQuery.js";
import {
  producerSummarySchema,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import { androidJniSummarySchema } from "../androidJniView.js";
import {
  androidComponentSummarySchema,
  androidComponentViewContextSchema,
  androidComponentViewRowSchema,
  androidManifestViewItemSchema,
  androidPackageSummarySchema,
} from "../androidPackageView.js";
import { androidMethodSummarySchema } from "../androidSymbolView.js";
import {
  androidClassSummarySchema,
  androidClassFieldRowSchema,
  androidClassMappingSymbolRowSchema,
  androidClassMethodRowSchema,
} from "../androidClassView.js";
import {
  androidClassFieldsViewRequestSchema,
  androidClassInnerClassesViewRequestSchema,
  androidClassMappingSymbolsViewRequestSchema,
  androidClassMethodsViewRequestSchema,
} from "../../android/androidClassQuery.js";
import {
  androidReferencesViewRequestSchema,
  androidReferenceTopClassesViewRequestSchema,
} from "../../android/androidReferencesQuery.js";
import {
  androidReferenceRowSchema,
  androidReferencesSummarySchema,
  androidReferencesTargetSchema,
  androidReferenceTopClassRowSchema,
} from "../androidReferencesView.js";

/** Exact package declarations with retained decoded manifest text. */
export const androidPackageSummaryViewResultSchema = producerSummarySchema(
  "inspect_android_package",
  androidPackageSummarySchema,
);

export const androidJniSummaryViewResultSchema = producerSummarySchema(
  "inspect_android_jni_bindings",
  androidJniSummarySchema,
);

export const androidJniPageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("android-jni"),
  parent_operation: z.literal("inspect_android_jni_bindings"),
  view: androidJniViewRequestSchema,
  items: androidJniViewItemsSchema,
  source: androidJniSummarySchema.pick({
    native_inventory: true,
    library_inventory: true,
    selection: true,
  }),
});

/** Class identity and counts; members page through the android-class view. */
export const androidClassSummaryViewResultSchema = producerSummarySchema(
  "inspect_android_class",
  androidClassSummarySchema,
);

/** Exact selected method body, source coverage and optional mapping facts. */
export const androidMethodSummaryViewResultSchema = producerSummarySchema(
  "inspect_android_method",
  androidMethodSummarySchema,
);

/** One page of the retained manifest text. */
export const androidManifestViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("android"),
  facet: z.literal("manifest"),
  view: androidManifestViewRequestSchema,
  item: androidManifestViewItemSchema,
  parent_operation: z.literal("inspect_android_package"),
});

export const androidComponentsViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  ...androidComponentViewContextSchema.shape,
  kind: z.literal("android"),
  facet: z.literal("components"),
  view: androidComponentsViewRequestSchema,
  items: z.array(androidComponentViewRowSchema),
  byte_limited: z.boolean(),
  parent_operation: z.literal("inspect_android_package"),
});

export const androidComponentSummaryViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  ...androidComponentViewContextSchema.shape,
  kind: z.literal("android"),
  facet: z.literal("component-summary"),
  view: androidComponentSummaryViewRequestSchema,
  summary: androidComponentSummarySchema,
  parent_operation: z.literal("inspect_android_package"),
});

export const androidAppFunctionsViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("android"),
  facet: z.literal("app-functions"),
  view: androidAppFunctionsViewRequestSchema,
  source_status: androidAppFunctionsSchema.shape.status,
  summary: androidAppFunctionsSummarySchema,
  app_functions: androidAppFunctionsSchema,
  parent_operation: z.literal("inspect_android_package"),
});

/** Counts of one retained trace_android_references result. */
export const androidReferencesSummaryViewResultSchema = producerSummarySchema(
  "trace_android_references",
  androidReferencesSummarySchema,
);

const referencesPageBase = {
  ...viewResultBaseFields,
  kind: z.literal("android-references"),
  parent_operation: z.literal("trace_android_references"),
  target: androidReferencesTargetSchema,
};

/** One page of retained using nodes, or of their distinct top classes. */
export const androidReferencesPageViewResultSchema = z.discriminatedUnion(
  "facet",
  [
    z.strictObject({
      ...referencesPageBase,
      facet: z.literal("references"),
      view: androidReferencesViewRequestSchema,
      items: z.array(androidReferenceRowSchema),
      byte_limited: z.boolean(),
    }),
    z.strictObject({
      ...referencesPageBase,
      facet: z.literal("top-classes"),
      view: androidReferenceTopClassesViewRequestSchema,
      items: z.array(androidReferenceTopClassRowSchema),
      byte_limited: z.boolean(),
    }),
  ],
);

const classPageBase = {
  ...viewResultBaseFields,
  kind: z.literal("android-class"),
  parent_operation: z.literal("inspect_android_class"),
};
const classPage = <View extends z.ZodType, Row extends z.ZodType>(
  view: View,
  row: Row,
) =>
  z.strictObject({
    ...classPageBase,
    view,
    class_name: z.string(),
    items: z.array(row),
    byte_limited: z.boolean(),
  });

/** Dispatch by kind and validate each member page against its selected facet. */
export const androidClassPageViewResultSchema = z
  .object({ kind: classPageBase.kind })
  .passthrough()
  .pipe(
    z.union([
      classPage(
        androidClassMethodsViewRequestSchema,
        androidClassMethodRowSchema,
      ),
      classPage(
        androidClassFieldsViewRequestSchema,
        androidClassFieldRowSchema,
      ),
      classPage(androidClassInnerClassesViewRequestSchema, z.string()),
      classPage(
        androidClassMappingSymbolsViewRequestSchema,
        androidClassMappingSymbolRowSchema,
      ),
    ]),
  );
