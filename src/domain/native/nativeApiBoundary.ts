import { z } from "zod";

const inferenceConfidenceSchema = z.enum(["low", "medium", "high"]);

const inferenceEvidenceSchema = z
  .object({
    kind: z.enum([
      "signature-source",
      "decompiler-type",
      "type-lock",
      "calling-convention",
      "jump-table",
    ]),
    source: z.string().min(1),
    detail: z.string().min(1),
  })
  .strict();

const inferredBoundaryTypeFacts = {
  ordinal: z.int().min(0).nullable(),
  name: z.string().min(1).nullable(),
  data_type: z.string().min(1),
  size_bytes: z.int().min(0).nullable(),
  storage: z.string().min(1).nullable(),
  confidence: inferenceConfidenceSchema,
  evidence: z.array(inferenceEvidenceSchema).min(1),
  decompiler_artifacts: z.array(
    z.enum([
      "recovered-signature",
      "register-or-stack-storage",
      "compiler-generated-variable",
    ]),
  ),
} as const;

const inferredReturnTypeSchema = z.strictObject({
  ...inferredBoundaryTypeFacts,
  role: z.literal("return"),
  ordinal: z.null(),
  name: z.null(),
});

const inferredParameterTypeSchema = z.strictObject({
  ...inferredBoundaryTypeFacts,
  role: z.literal("parameter"),
  ordinal: z.int().min(0),
});

/** Provider basis of a reported parameter list, and whether it admits variable arguments. */
export const nativeParameterListSchema = z.strictObject({
  basis: z
    .enum(["signature", "recovered"])
    .describe(
      "signature: the provider fixed these parameters from the function's stored, non-default signature (see signature_source); that signature has no other fixed parameters. recovered: the decompiler inferred them from observed uses and may omit parameters.",
    ),
  variadic: z
    .boolean()
    .describe(
      "Whether the provider's prototype is variadic. With signature basis, variable arguments follow the listed fixed parameters. With recovered basis, the fixed prefix may be incomplete. No storage is reported for variable arguments. false reports the selected prototype, not proof that the original source function is fixed-arity.",
    ),
});

const jumpTableDataSourceSchema = z
  .object({
    address: z.string().min(1),
    provenance: z.enum([
      "ghidra-decompiler-load-table",
      "ghidra-dispatch-block-data-reference",
      "ghidra-aarch64-byte-table",
      "ghidra-aarch64-halfword-table",
    ]),
    entry_size_bytes: z.int().min(1).nullable(),
    entry_count: z.int().min(0).nullable(),
    confidence: inferenceConfidenceSchema,
    evidence: z.array(inferenceEvidenceSchema).min(1),
  })
  .strict();

const jumpTableMappingSchema = z
  .object({
    case_value: z.int().nullable(),
    target_address: z.string().min(1),
    confidence: inferenceConfidenceSchema,
    evidence: z.array(inferenceEvidenceSchema).min(1),
  })
  .strict();

const jumpTableDefaultTargetSchema = z.strictObject({
  target_address: z.string().min(1),
  confidence: inferenceConfidenceSchema,
  evidence: z.array(inferenceEvidenceSchema).min(1),
});

const inferredJumpTableSchema = z
  .object({
    dispatch_address: z.string().min(1),
    data_sources: z.array(jumpTableDataSourceSchema),
    mappings: z.array(jumpTableMappingSchema),
    default_targets: z.array(jumpTableDefaultTargetSchema),
    limitations: z.array(z.string()),
  })
  .strict();

const prototypeConflictFacts = {
  inferred_signature: z.string().min(1),
  signature_source: z.string().min(1),
  inferred_parameter_count: z.int().nonnegative(),
  instruction_address: z.string().min(1),
  instruction: z.string().min(1),
  unresolved_assumptions: z.array(z.string().min(1)).min(1),
} as const;
const prototypeConflictSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...prototypeConflictFacts,
    kind: z.literal("stack-argument-read"),
    frame_offset_bytes: z.int().positive(),
  }),
  z.strictObject({
    ...prototypeConflictFacts,
    kind: z.literal("return-stack-cleanup"),
    cleanup_bytes: z.int().nonnegative(),
    inferred_stack_bytes: z.int().nonnegative(),
  }),
]);

/** One instruction-level disagreement between an inferred prototype and observed code. */
export type NativePrototypeConflict = z.infer<typeof prototypeConflictSchema>;

export const availableNativeApiBoundarySchema = z
  .object({
    available: z.literal(true),
    provenance: z.string().min(1),
    signature_source: z.string().min(1),
    calling_convention: z.string().min(1),
    return_type: inferredReturnTypeSchema,
    parameters: z.array(inferredParameterTypeSchema),
    parameter_list: nativeParameterListSchema
      .exactOptional()
      .describe(
        "Absent when the provider did not report it, as in older Evidence; parameter completeness and variable arguments then remain unknown.",
      ),
    /** Omitted on older dossiers or providers without an instruction consistency check. */
    prototype_conflicts: z.array(prototypeConflictSchema).exactOptional(),
    jump_tables: z.array(inferredJumpTableSchema),
    pseudocode: z
      .object({
        classification: z.literal("decompiler-generated-non-source"),
        compilable: z.literal(false),
      })
      .strict(),
    decompiler_artifacts: z.array(
      z.enum([
        "recovered-signature",
        "register-and-stack-variables",
        "compiler-generated-control-flow",
        "pointer-arithmetic",
        "pseudocode",
      ]),
    ),
    limitations: z.array(z.string()),
  })
  .strict();

export const unavailableNativeApiBoundarySchema = z
  .object({
    available: z.literal(false),
    reason: z.string().min(1),
    residual_unknowns: z.array(z.string().min(1)).min(1),
  })
  .strict();

/** Provider-neutral native API boundary observations attached to a function dossier. */
export const nativeApiBoundarySchema = z.discriminatedUnion("available", [
  unavailableNativeApiBoundarySchema,
  availableNativeApiBoundarySchema,
]);

/** One validated provider-neutral native API boundary observation. */
export type NativeApiBoundary = z.infer<typeof nativeApiBoundarySchema>;

const nativeApiInspectionSubstepSchema = z
  .object({
    operation: z.enum([
      "analyze_function",
      "project_native_api_boundary",
      "preserve_residual_unknowns",
    ]),
    status: z.enum(["completed", "unsupported"]),
    observations: z.array(z.string().min(1)),
  })
  .strict();

/** Agent-facing projection of structured native API reconstruction substeps. */
export const nativeApiInspectionResultSchema = z
  .object({
    procedure: z
      .object({
        address: z.string().min(1),
        name: z.string().min(1),
      })
      .strict(),
    boundary: nativeApiBoundarySchema,
    substeps: z.array(nativeApiInspectionSubstepSchema).length(3),
    unsupported_branches: z.array(z.string().min(1)),
    residual_unknowns: z.array(z.string().min(1)),
  })
  .strict();

/** One validated agent-facing native API inspection result. */
export type NativeApiInspectionResult = z.infer<
  typeof nativeApiInspectionResultSchema
>;
