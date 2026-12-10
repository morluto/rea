import { z } from "zod";

import {
  analysisViewPageFields,
  nameFilter,
} from "../analysisView/analysisViewPageFields.js";

/** Declared methods in the engine's order, each overload a row. */
export const androidClassMethodsViewRequestSchema = z.strictObject({
  ...analysisViewPageFields("android-class"),
  facet: z.literal("methods"),
  names: nameFilter("Exact method names"),
  name_prefixes: nameFilter("Method name prefixes, matched exactly"),
  constructors: z
    .boolean()
    .optional()
    .describe("true selects only constructors; false excludes them"),
});

/** Declared fields with their encoded static final values. */
export const androidClassFieldsViewRequestSchema = z.strictObject({
  ...analysisViewPageFields("android-class"),
  facet: z.literal("fields"),
  names: nameFilter("Exact field names"),
  name_prefixes: nameFilter("Field name prefixes, matched exactly"),
  static_values: z
    .boolean()
    .optional()
    .describe(
      "true selects fields with an encoded static value; false selects the rest",
    ),
});

/** Inner class names. */
export const androidClassInnerClassesViewRequestSchema = z.strictObject({
  ...analysisViewPageFields("android-class"),
  limit: z.int().positive().default(256),
  facet: z.literal("inner-classes"),
});

/** Symbols of the caller-selected R8/ProGuard mapping. */
export const androidClassMappingSymbolsViewRequestSchema = z.strictObject({
  ...analysisViewPageFields("android-class"),
  facet: z.literal("mapping-symbols"),
});

export const androidClassViewRequestSchema = z.discriminatedUnion("facet", [
  androidClassMethodsViewRequestSchema,
  androidClassFieldsViewRequestSchema,
  androidClassInnerClassesViewRequestSchema,
  androidClassMappingSymbolsViewRequestSchema,
]);
