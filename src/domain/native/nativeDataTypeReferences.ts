import { z } from "zod";
import {
  DEFAULT_NATIVE_TYPE_REFERENCE_MAX_FUNCTIONS,
  DEFAULT_NATIVE_TYPE_REFERENCE_MAX_REFERENCES,
  DEFAULT_NATIVE_TYPE_REFERENCE_PAGE,
  MAXIMUM_NATIVE_TYPE_REFERENCE_FAILURE_REASON_UTF16,
  MAXIMUM_NATIVE_TYPE_REFERENCE_FAILURES,
  MAXIMUM_NATIVE_TYPE_REFERENCE_MAX_FUNCTIONS,
  MAXIMUM_NATIVE_TYPE_REFERENCE_MAX_REFERENCES,
  MAXIMUM_NATIVE_TYPE_REFERENCE_PAGE,
} from "../analysisResourceLimits.js";
import { nativeDataTypeSchema } from "./nativeDataType.js";

/** Opaque continuation bound to one session, revision, query, controls and observed result. */
export const nativeTypeReferenceCursorSchema = z
  .string()
  .regex(/^tr1:[0-9a-f]{64}:[0-9a-f]{64}:(?:0|[1-9][0-9]{0,8})$/u);

/** Select one database type, optionally one member, and how far to look for its uses. */
export const nativeDataTypeReferencesInputSchema = z.strictObject({
  type: z
    .string()
    .min(1)
    .describe(
      "Exact database category path, e.g. /rea_caller_defined/session, as define_native_data_types and inspect_native_data_type report it",
    ),
  field: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Struct or union member name, or enum member name; omit to find every use of the type",
    ),
  procedure: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Examine only this function (name or entry address); typed data outside it is omitted",
    ),
  discover_types: z
    .boolean()
    .optional()
    .describe(
      "Also decompile callers of functions whose signature uses the type and functions holding typed data of it (default false: only functions whose applied signature or variables use the type)",
    ),
  max_functions: z
    .int()
    .min(1)
    .max(MAXIMUM_NATIVE_TYPE_REFERENCE_MAX_FUNCTIONS)
    .optional()
    .describe(
      `Most functions to decompile (default ${String(DEFAULT_NATIVE_TYPE_REFERENCE_MAX_FUNCTIONS)}); the rest are reported as skipped, never refused`,
    ),
  max_references: z
    .int()
    .min(1)
    .max(MAXIMUM_NATIVE_TYPE_REFERENCE_MAX_REFERENCES)
    .optional()
    .describe(
      `Most distinct references retained across all pages (default ${String(DEFAULT_NATIVE_TYPE_REFERENCE_MAX_REFERENCES)}); later ones are not retained and coverage reports the budget reached, never refused`,
    ),
  limit: z
    .int()
    .min(1)
    .max(MAXIMUM_NATIVE_TYPE_REFERENCE_PAGE)
    .optional()
    .describe(
      `Most references on this page (default ${String(DEFAULT_NATIVE_TYPE_REFERENCE_PAGE)})`,
    ),
  cursor: nativeTypeReferenceCursorSchema
    .optional()
    .describe(
      "next_cursor from the same session, analysis revision, query and decompilation controls; page size may change",
    ),
  document: z.string().optional(),
});

export const nativeTypeReferenceAccessSchema = z.enum([
  "read",
  "write",
  "read-write",
  "address-of",
  "declaration",
  "unknown",
]);

export const nativeTypeReferenceSourceSchema = z.enum([
  "listing-typed-data",
  "function-signature",
  "requested-procedure",
  "decompiler-discovered",
]);

/** Uses of one type or field within the reported coverage; absence outside it stays unknown. */
export const nativeDataTypeReferencesSchema = z
  .strictObject({
    type: z.strictObject({
      id: z.string().min(1),
      name: z.string().min(1),
      kind: nativeDataTypeSchema.shape.kind,
    }),
    field: z.string().min(1).nullable(),
    references: z.array(
      z.strictObject({
        address: z.string().min(1),
        procedure: z
          .strictObject({ name: z.string().min(1), address: z.string().min(1) })
          .nullable()
          .describe("Containing function; null for data outside functions"),
        access: nativeTypeReferenceAccessSchema.describe(
          "read, write or read-write when a field address reaches a decompiler LOAD or STORE; bit-field extraction is read and insertion is write; address-of for other address flows; declaration for typed data, parameters, locals and return types",
        ),
        matched: z
          .string()
          .min(1)
          .describe(
            "The member matched, or the type name for a whole-type use",
          ),
        source: nativeTypeReferenceSourceSchema.describe(
          "listing-typed-data: defined data and incoming references to it; function-signature: a function whose applied signature or variables use the type; requested-procedure: the function procedure selected, examined although its signature does not use the type; decompiler-discovered: a function examined only by type discovery",
        ),
      }),
    ),
    total_references: z.int().nonnegative(),
    next_cursor: nativeTypeReferenceCursorSchema.nullable(),
    coverage: z.strictObject({
      listing_searched: z
        .boolean()
        .describe(
          "Whether defined data was searched for the selected type or member",
        ),
      signature_functions: z.int().nonnegative(),
      discovery: z
        .enum(["not-requested", "ran", "not-applicable"])
        .describe("not-applicable: procedure selected one function"),
      candidate_functions: z.int().nonnegative(),
      functions_examined: z.int().nonnegative(),
      functions_skipped_budget: z.int().nonnegative(),
      functions_failed: z.int().nonnegative(),
      failed_functions: z
        .array(
          z.strictObject({
            procedure: z.strictObject({
              name: z.string().min(1),
              address: z.string().min(1),
            }),
            code: z
              .enum([
                "decompile_timed_out",
                "decompile_failed",
                "no_decompilation",
              ])
              .describe(
                "decompile_timed_out: raise ghidra.decompile_timeout_seconds; decompile_failed: Ghidra's decompiler reported an error; no_decompilation: Ghidra returned no C for the function",
              ),
            reason: z
              .string()
              .min(1)
              .max(MAXIMUM_NATIVE_TYPE_REFERENCE_FAILURE_REASON_UTF16),
          }),
        )
        .max(MAXIMUM_NATIVE_TYPE_REFERENCE_FAILURES)
        .describe(
          `The first ${String(MAXIMUM_NATIVE_TYPE_REFERENCE_FAILURES)} failed candidates with Ghidra's reason; functions_failed counts them all`,
        ),
      max_functions: z.int().positive(),
      max_references: z.int().positive(),
      references_budget_reached: z
        .boolean()
        .describe(
          "Distinct references reached max_references; later observations were not retained",
        ),
      complete: z
        .boolean()
        .describe(
          "Every candidate function was decompiled and every reference retained; false leaves uses in skipped or failed functions, or past max_references, unknown",
        ),
    }),
    limitations: z.array(z.string()),
  })
  .superRefine((value, context) => {
    const coverage = value.coverage;
    if (
      coverage.functions_examined +
        coverage.functions_skipped_budget +
        coverage.functions_failed !==
      coverage.candidate_functions
    )
      context.addIssue({
        code: "custom",
        path: ["coverage", "candidate_functions"],
        message:
          "Examined, skipped and failed functions must account for every candidate",
      });
    if (
      coverage.failed_functions.length !==
      Math.min(
        coverage.functions_failed,
        MAXIMUM_NATIVE_TYPE_REFERENCE_FAILURES,
      )
    )
      context.addIssue({
        code: "custom",
        path: ["coverage", "failed_functions"],
        message:
          "failed_functions must name every failed candidate up to its bound",
      });
    if (
      coverage.complete !==
      (coverage.functions_skipped_budget === 0 &&
        coverage.functions_failed === 0 &&
        !coverage.references_budget_reached)
    )
      context.addIssue({
        code: "custom",
        path: ["coverage", "complete"],
        message:
          "complete must reflect skipped and failed functions and the reference budget",
      });
    if (
      coverage.references_budget_reached
        ? value.total_references !== coverage.max_references
        : value.total_references > coverage.max_references
    )
      context.addIssue({
        code: "custom",
        path: ["total_references"],
        message:
          "Retained references fill max_references exactly when its budget is reached and never exceed it",
      });
    if (coverage.discovery !== "ran")
      value.references.forEach((reference, index) => {
        if (reference.source === "decompiler-discovered")
          context.addIssue({
            code: "custom",
            path: ["references", index, "source"],
            message:
              "decompiler-discovered rows require coverage.discovery ran",
          });
      });
    if (value.references.length > value.total_references)
      context.addIssue({
        code: "custom",
        path: ["total_references"],
        message: "A page cannot hold more references than the total",
      });
  });

/** Collected facts from an interrupted search, not a resumable page or a complete result. */
export const nativeTypeReferencesPartialSchema = z
  .strictObject({
    kind: z.literal("native-type-reference-partial"),
    operation: z.literal("find_native_type_references"),
    type: nativeDataTypeReferencesSchema.shape.type,
    field: nativeDataTypeReferencesSchema.shape.field,
    references: nativeDataTypeReferencesSchema.shape.references.max(
      MAXIMUM_NATIVE_TYPE_REFERENCE_PAGE,
    ),
    total_references: z.null(),
    next_cursor: z.null(),
    observed_references: z.int().nonnegative(),
    omitted_observed_references: z.int().nonnegative(),
    coverage: z.strictObject({
      stage: z.enum([
        "listing",
        "signatures",
        "discovery",
        "decompilation",
        "completed",
      ]),
      listing_searched: z.boolean(),
      signature_functions: z.int().nonnegative().nullable(),
      candidate_functions: z.int().nonnegative().nullable(),
      functions_examined: z.int().nonnegative(),
      functions_skipped_budget: z.int().nonnegative(),
      functions_failed: z.int().nonnegative(),
      functions_unexamined: z.int().nonnegative().nullable(),
      failed_functions:
        nativeDataTypeReferencesSchema.shape.coverage.shape.failed_functions,
      max_functions: z.int().positive(),
      max_references: z.int().positive(),
      references_budget_reached: z.boolean(),
      complete: z.literal(false),
    }),
    limitations: z.array(z.string()),
  })
  .superRefine((value, context) => {
    if (
      value.references.length + value.omitted_observed_references !==
      value.observed_references
    )
      context.addIssue({
        code: "custom",
        path: ["observed_references"],
        message:
          "Returned and omitted rows must account for every collected reference",
      });
    const c = value.coverage;
    if (
      c.candidate_functions !== null &&
      (c.functions_unexamined === null ||
        c.functions_examined +
          c.functions_skipped_budget +
          c.functions_failed +
          c.functions_unexamined !==
          c.candidate_functions)
    )
      context.addIssue({
        code: "custom",
        path: ["coverage", "candidate_functions"],
        message:
          "Completed, failed, budget-skipped and unexamined functions must account for the known candidates",
      });
    if (c.candidate_functions === null && c.functions_unexamined !== null)
      context.addIssue({
        code: "custom",
        path: ["coverage", "functions_unexamined"],
        message:
          "Unexamined candidate count is unknown until candidate discovery completes",
      });
    if (
      c.failed_functions.length !==
      Math.min(c.functions_failed, MAXIMUM_NATIVE_TYPE_REFERENCE_FAILURES)
    )
      context.addIssue({
        code: "custom",
        path: ["coverage", "failed_functions"],
        message:
          "Failed candidates must retain their available failure descriptions",
      });
  });
export type NativeTypeReferencesPartial = z.infer<
  typeof nativeTypeReferencesPartialSchema
>;
