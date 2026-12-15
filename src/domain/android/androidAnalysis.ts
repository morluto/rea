import { z } from "zod";
import {
  absoluteLocalPathStringSchema,
  localPathStringSchema,
} from "../localPath.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { androidManifestComponentsSchema } from "./androidManifestComponents.js";
import {
  androidViewRequestSchema,
  validateAndroidPackageDelivery,
} from "./androidPackageQuery.js";
import { androidMappingReportSchema } from "./androidMapping.js";
import { dexDescriptorSchema } from "./dexTypes.js";
import {
  androidJniSelectionSchema,
  androidJniReportSchema,
  type AndroidJniSelection,
} from "./androidJniBindings.js";
import { androidJniViewRequestSchema } from "./androidJniQuery.js";
import { androidReferencesViewSchema } from "./androidReferencesQuery.js";
import { androidClassViewRequestSchema } from "./androidClassQuery.js";

const target = {
  path: localPathStringSchema.describe(
    "Local APK path; the target is never executed",
  ),
  backend: z
    .enum(["jadx", "asc"])
    .optional()
    .describe(
      "Explicit Android backend; omitted keeps JADX. ASC currently supports class discovery only and does not fall back to JADX.",
    ),
};
const classTarget = {
  ...target,
  class_name: z.string().min(1).describe("Exact fully qualified class name"),
};
const mappingPath = {
  mapping_path: absoluteLocalPathStringSchema
    .optional()
    .describe(
      "Absolute local R8/ProGuard mapping.txt; names are annotated, never replaced",
    ),
};

/**
 * Default page of class-name matches: an empty query lists every class, and
 * a large APK has tens of thousands.
 */
export const ANDROID_CLASS_SEARCH_PAGE = 256;

/** Caller intent for static Android inspection, independent of its engine. */
export const androidInputSchemas = {
  inspect_android_package: z.strictObject(target),
  inspect_android_jni_bindings: androidJniSelectionSchema.extend(target),
  search_android_classes: z.strictObject({
    ...target,
    query: z
      .string()
      .describe("Case-sensitive class-name substring; empty lists all classes"),
    limit: z
      .int()
      .positive()
      .default(ANDROID_CLASS_SEARCH_PAGE)
      .describe(
        `Maximum number of matching class names to return (default ${String(ANDROID_CLASS_SEARCH_PAGE)}); next_offset starts the next page`,
      ),
    offset: z
      .int()
      .nonnegative()
      .optional()
      .describe("Zero-based starting match index; defaults to 0"),
  }),
  inspect_android_class: z.strictObject({ ...classTarget, ...mappingPath }),
  inspect_android_method: z.strictObject({
    ...classTarget,
    ...mappingPath,
    method_name: z.string().min(1),
    overload_index: z
      .int()
      .nonnegative()
      .optional()
      .describe(
        "Explicit index among same-name methods; required when ambiguous",
      ),
  }),
  trace_android_references: z.strictObject({
    ...classTarget,
    class_name: classTarget.class_name.describe(
      "Exact APK-defined class, or an externally referenced DEX class when method_name is selected",
    ),
    method_name: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Omit for class references; select ambiguous methods with overload_index",
      ),
    overload_index: z
      .int()
      .nonnegative()
      .optional()
      .describe(
        "Index among same-name APK methods or observed external DEX prototypes; requires method_name",
      ),
  }),
} as const;

/** JNI selection excludes target path and backend routing fields. */
export const androidJniSelectionFromInput = (
  input: z.infer<typeof androidInputSchemas.inspect_android_jni_bindings>,
): AndroidJniSelection => ({
  ...(input.class_name === undefined ? {} : { class_name: input.class_name }),
  ...(input.method_names === undefined
    ? {}
    : { method_names: input.method_names }),
  ...(input.descriptors === undefined
    ? {}
    : { descriptors: input.descriptors }),
  ...(input.abis === undefined ? {} : { abis: input.abis }),
  ...(input.library_paths === undefined
    ? {}
    : { library_paths: input.library_paths }),
});

/** Optional retained delivery is separate from the engine's APK request. */
export const androidPackageInspectionInputSchema =
  androidInputSchemas.inspect_android_package
    .extend({
      detail: z.enum(["complete", "summary"]).optional(),
      view: androidViewRequestSchema.optional(),
    })
    .superRefine(validateAndroidPackageDelivery);

/** Delivery is an adapter/application choice, never a provider analysis option. */
export const androidSymbolInspectionInputSchemas = {
  inspect_android_class: androidInputSchemas.inspect_android_class
    .extend({
      detail: z.enum(["complete", "summary"]).optional(),
      view: androidClassViewRequestSchema.optional(),
    })
    .superRefine(validateAndroidPackageDelivery),
  inspect_android_method: androidInputSchemas.inspect_android_method.extend({
    detail: z.enum(["complete", "summary"]).optional(),
  }),
} as const;

/** Reference delivery and its view never reach the engine. */
export const androidReferencesInspectionInputSchema =
  androidInputSchemas.trace_android_references
    .extend({
      detail: z.enum(["complete", "summary"]).optional(),
      view: androidReferencesViewSchema.optional(),
    })
    .superRefine(validateAndroidPackageDelivery);

/** JNI selection changes analysis; delivery only selects retained views. */
export const androidJniInspectionInputSchema =
  androidInputSchemas.inspect_android_jni_bindings
    .extend({
      detail: z.enum(["complete", "summary"]).default("summary"),
      view: androidJniViewRequestSchema.optional(),
    })
    .superRefine(validateAndroidPackageDelivery);

/** Supported static Android operations. */
export type AndroidOperation = keyof typeof androidInputSchemas;
/** Validated Android requests carry their selected operation. */
export type AndroidRequest = {
  [Name in AndroidOperation]: {
    operation: Name;
    input: z.infer<(typeof androidInputSchemas)[Name]>;
  };
}[AndroidOperation];

/** Validate operation and input together so their types remain correlated. */
export const androidRequestSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("inspect_android_jni_bindings"),
    input: androidInputSchemas.inspect_android_jni_bindings,
  }),
  z.strictObject({
    operation: z.literal("inspect_android_package"),
    input: androidInputSchemas.inspect_android_package,
  }),
  z.strictObject({
    operation: z.literal("search_android_classes"),
    input: androidInputSchemas.search_android_classes,
  }),
  z.strictObject({
    operation: z.literal("inspect_android_class"),
    input: androidInputSchemas.inspect_android_class,
  }),
  z.strictObject({
    operation: z.literal("inspect_android_method"),
    input: androidInputSchemas.inspect_android_method,
  }),
  z.strictObject({
    operation: z.literal("trace_android_references"),
    input: androidInputSchemas.trace_android_references,
  }),
]);

const textCoverage = z.strictObject({
  status: knownCoverageStatusSchema,
  text: z.string(),
  reported_total_bytes: z.int().nonnegative().nullable(),
});

const integral = <Type extends string>(type: Type, min: number, max: number) =>
  z.strictObject({
    type: z.literal(type),
    value: z.int().min(min).max(max),
  });
const LONG_MIN = -(2n ** 63n);
const LONG_MAX = 2n ** 63n - 1n;
/** Finite text must name a value of the given width; only zero text may round to zero. */
const floating = <Type extends "float" | "double">(
  type: Type,
  round: (value: number) => number,
) =>
  z.strictObject({
    type: z.literal(type),
    value: z
      .string()
      .regex(/^(?:NaN|-?Infinity|-?\d+\.\d+(?:E-?\d+)?)$/u)
      .refine((text) => {
        if (/^(?:NaN|-?Infinity)$/u.test(text)) return true;
        const rounded = round(Number(text));
        return (
          Number.isFinite(rounded) &&
          (rounded !== 0 || /^-?0\.0+(?:E-?\d+)?$/u.test(text))
        );
      }),
  });
/** A static final field's DEX static value; wide and floating values keep Java text. */
export const dexStaticValueSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("boolean"), value: z.boolean() }),
  integral("byte", -128, 127),
  integral("short", -32_768, 32_767),
  integral("char", 0, 65_535),
  integral("int", -2_147_483_648, 2_147_483_647),
  z.strictObject({
    type: z.literal("long"),
    value: z
      .string()
      .regex(/^(?:0|-?[1-9]\d*)$/u, { abort: true })
      .refine((text) => {
        const value = BigInt(text);
        return value >= LONG_MIN && value <= LONG_MAX;
      }),
  }),
  floating("float", Math.fround),
  floating("double", (value) => value),
  z.strictObject({ type: z.literal("string"), value: z.string() }),
]);

const method = z.strictObject({
  name: z.string(),
  reported_signature: z.string(),
  overload_index: z.int().nonnegative(),
  is_constructor: z.boolean(),
  dex_descriptor: dexDescriptorSchema,
});
/** Exact member selector shared with follow-up APK method inspection. */
export const androidMethodSelectorSchema = z.strictObject({
  class_name: z.string().min(1),
  method_name: z.string().min(1),
  overload_index: z.int().nonnegative(),
});
const engine = z.strictObject({
  name: z.string().min(1),
  version: z.string().nullable(),
  artifact_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  source_revision: z.string().nullable(),
  worker_count: z.int().positive(),
  heap_limit_mib: z.int().positive().nullable(),
});
const common = { engine };
const classSearchResult = z.strictObject({
  ...common,
  query: z.string(),
  total_classes: z.int().nonnegative(),
  matches: z.array(z.string()),
  next_offset: z
    .int()
    .nonnegative()
    .nullable()
    .describe(
      "Offset of the next page of matches; null when no match follows this page",
    ),
  duplicate_names: z.array(
    z.strictObject({ name: z.string(), occurrences: z.int().min(2) }),
  ),
  coverage: knownCoverageStatusSchema,
});

/** Portable observations with explicit decompiler and identity limitations. */
const methodInspectionIdentity = {
  ...common,
  class_name: z.string(),
  method,
  overload_count: z.int().positive(),
  mapping: androidMappingReportSchema.exactOptional(),
};

export const androidResultSchemas = {
  inspect_android_jni_bindings: androidJniReportSchema.extend(common),
  inspect_android_package: z.strictObject({
    ...common,
    package_name: z.string().nullable(),
    version_name: z.string().nullable(),
    version_code: z.string().nullable(),
    min_sdk: z.string().nullable(),
    target_sdk: z.string().nullable(),
    permissions: z.array(z.string()),
    manifest: textCoverage,
    components: androidManifestComponentsSchema,
    class_count: z.int().nonnegative(),
    resource_count: z.int().nonnegative(),
    signature_verification: z.literal("not_performed"),
  }),
  search_android_classes: z.union([
    classSearchResult,
    classSearchResult.extend({
      inventory_kind: z
        .literal("dex_definitions")
        .describe(
          "ASC inventories raw DEX definitions including inner/synthetic classes, not JADX top-level aliases. Omitted preserves the existing JADX inventory.",
        ),
    }),
  ]),
  inspect_android_class: z.strictObject({
    ...common,
    class_name: z.string(),
    methods: z.array(method),
    fields: z.array(
      z.strictObject({
        name: z.string(),
        reported_type: z.string(),
        /** Null unless a static final field encodes a supported non-null value; initializers are not applied. */
        dex_static_value: dexStaticValueSchema.nullable(),
      }),
    ),
    inner_classes: z.array(z.string()),
    mapping: androidMappingReportSchema.exactOptional(),
  }),
  inspect_android_method: z.union([
    z.strictObject({
      ...methodInspectionIdentity,
      representation: z.enum(["java", "smali"]),
      body_status: z.enum(["available", "not_available"]),
      fell_back: z.boolean(),
      markers: z.array(z.string()),
      source: textCoverage,
    }),
    z.strictObject({
      ...methodInspectionIdentity,
      representation: z.null(),
      body_status: z.literal("not_available"),
      body_unavailable_reason: z.string().min(1),
      fell_back: z.literal(false),
      markers: z.array(z.string()),
      source: z.null(),
    }),
  ]),
  trace_android_references: z.strictObject({
    ...common,
    target_definition: z.enum(["defined", "external"]),
    /** External results inventory directly encoded invokes, not reflection or dispatch. */
    reference_scope: z.literal("direct_dex_invokes").exactOptional(),
    class_name: z.string(),
    method_name: z.string().nullable(),
    overload_index: z.int().nonnegative().nullable(),
    reported_signature: z.string().nullable(),
    dex_descriptor: dexDescriptorSchema.nullable(),
    total: z.int().nonnegative(),
    /** Position coverage is separate from the complete using-node inventory. */
    direct_invokes_coverage: z.strictObject({
      complete_using_nodes: z.int().nonnegative(),
      partial_using_nodes: z.int().nonnegative(),
      unknown_using_nodes: z.int().nonnegative(),
      recorded_sites: z.int().nonnegative(),
    }),
    references: z.array(
      z.strictObject({
        kind: z.string(),
        name: z.string(),
        reported_full_name: z.string(),
        containing_class: z.string(),
        top_class: z.string(),
        source_line: z.null(),
        dex_offset: z.null(),
        /** An explicit follow-up selector accepted by inspect_android_method. */
        source_selector: androidMethodSelectorSchema.exactOptional(),
        /** false means transport-bounded instruction evidence; null is unknown. */
        direct_invokes_exhaustive: z.boolean().nullable(),
        /** Raw direct invoke instructions inside this using node, when available. */
        direct_invokes: z
          .array(
            z.strictObject({
              dex_entry: z.string().min(1),
              source_raw_method_id: z.string().min(1),
              dex_code_unit_offset: z.int().nonnegative(),
              dex_method_index: z.int().nonnegative(),
              opcode: z.string().regex(/^INVOKE_/u),
            }),
          )
          .nullable(),
      }),
    ),
    coverage: z.literal("complete"),
    reference_unit: z.literal("using_node"),
  }),
} as const;
