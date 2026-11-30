import { z } from "zod";
import { requirePresence } from "../schemaConstraints.js";
import { err, ok, type Result } from "../result.js";
import { AnalysisOutputError } from "../analysisErrorCore.js";
import { analysisSettingLimitSchema } from "../analysisSettingDefinitions.js";
import type { JsonValue } from "../jsonValue.js";
import {
  procedureIdentitySchema,
  localVariableSchema,
} from "./procedureInfo.js";
import { analysisStringSchema } from "./nativeString.js";
import {
  referenceEdgeSchema,
  unresolvedCallSchema,
} from "./nativeReference.js";
import {
  swiftStringLiteralSchema,
  swiftStringLiteralOmissionSchema,
} from "./swiftStringLiteral.js";
import { nativeApiBoundarySchema } from "./nativeApiBoundary.js";
import { nativeValueFlowSchema } from "./nativeValueFlow.js";

/** Provider-neutral complete raw-instruction list for one analyzed function. */
export const functionInstructionWindowSchema = z
  .object({
    procedure: procedureIdentitySchema,
    instructions: z.array(z.string()),
    limitations: z.array(z.string()),
  })
  .strict();

const facetAvailabilitySchema = z.discriminatedUnion("available", [
  z.object({ available: z.literal(true) }).strict(),
  z.object({ available: z.literal(false), reason: z.string().min(1) }).strict(),
]);

/** Provider-declared availability per dossier facet; an omitted facet declares nothing. */
export const functionFacetAvailabilitySchema = z
  .object({
    pseudocode: facetAvailabilitySchema.exactOptional(),
    assembly: facetAvailabilitySchema.exactOptional(),
    comments: facetAvailabilitySchema.exactOptional(),
    callers: facetAvailabilitySchema.exactOptional(),
    callees: facetAvailabilitySchema.exactOptional(),
    references: facetAvailabilitySchema.exactOptional(),
    strings_names: facetAvailabilitySchema.exactOptional(),
    cfg: facetAvailabilitySchema.exactOptional(),
  })
  .strict();

const structureScopeSchema = z.enum([
  "bounded-reachability",
  "exact-target",
  "outgoing-selection",
]);
export const scopedFunctionFacetSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("unknown"),
    scope: structureScopeSchema,
    reason: z.string().min(1),
  }),
  z.strictObject({
    status: z.enum(["complete-within-window", "partial"]),
    scope: structureScopeSchema,
    window: z
      .strictObject({ start: z.string(), end: z.string() })
      .exactOptional(),
    omitted_rows: z.int().positive().exactOptional(),
    limit: analysisSettingLimitSchema.exactOptional(),
    remediation: z.strictObject({ action: z.string().min(1) }).exactOptional(),
    source: z.strictObject({
      producer: z.string().min(1),
      sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      bytes: z.int().nonnegative(),
    }),
  }),
]);

/** Scoped producer coverage is independent of which retained rows a view pages. */
export const scopedFunctionCoverageSchema = z.strictObject({
  cfg: scopedFunctionFacetSchema.exactOptional(),
  incoming_references: scopedFunctionFacetSchema.exactOptional(),
  outgoing_references: scopedFunctionFacetSchema.exactOptional(),
});

export const FUNCTION_DOSSIER_LIMITATION_CODES = [
  "unresolved_computed_or_indirect_flows",
  "provider_specific_representations",
] as const;

export const functionDossierLimitationCodeSchema = z.enum(
  FUNCTION_DOSSIER_LIMITATION_CODES,
);

const SWIFT_LITERALS_TOGETHER =
  "Swift literals and their omissions must be recorded together";

export const functionDossierSchema = requirePresence(
  z
    .object({
      procedure: procedureIdentitySchema.safeExtend({
        signature: z.string().nullable(),
        locals: z.array(localVariableSchema),
      }),
      pseudocode: z.string(),
      assembly: z.array(z.string()),
      comments: z.array(
        z
          .object({
            address: z.string(),
            kind: z.enum(["comment", "inline"]),
            text: z.string(),
          })
          .strict(),
      ),
      callers: z.array(procedureIdentitySchema),
      callees: z.array(procedureIdentitySchema),
      incoming_references: z.array(referenceEdgeSchema),
      outgoing_references: z.array(referenceEdgeSchema),
      unresolved_calls: z.array(unresolvedCallSchema).exactOptional(),
      referenced_strings: z.array(
        analysisStringSchema.extend({ source_address: z.string() }),
      ),
      referenced_names: z.array(
        z
          .object({
            address: z.string(),
            value: z.string(),
            source_address: z.string(),
          })
          .strict(),
      ),
      swift_string_literals: z
        .array(swiftStringLiteralSchema)
        .exactOptional()
        .describe(
          "Swift String literals decoded from constant register values. Absent when the provider does not decode them for this target.",
        ),
      swift_string_literal_omissions: z
        .array(swiftStringLiteralOmissionSchema)
        .exactOptional()
        .describe(
          "Literal candidates omitted for capacity or unresolved control flow. Present exactly when swift_string_literals is present; empty when all examined use sites were classified.",
        ),
      basic_blocks: z.array(
        z
          .object({
            start: z.string(),
            end: z.string(),
            successors: z.array(z.string()),
            successor_edges: z
              .array(
                z.discriminatedUnion("kind", [
                  z.strictObject({
                    kind: z.enum(["branch", "fallthrough"]),
                    target: z.string(),
                  }),
                  z.strictObject({
                    kind: z.enum(["indirect", "unresolved"]),
                    target: z.null(),
                  }),
                ]),
              )
              .exactOptional(),
          })
          .strict(),
      ),
      native_api: nativeApiBoundarySchema.nullable(),
      native_value_flow: nativeValueFlowSchema.nullable(),
      facet_availability: functionFacetAvailabilitySchema.exactOptional(),
      scoped_coverage: scopedFunctionCoverageSchema.exactOptional(),
      limitation_codes: z
        .array(functionDossierLimitationCodeSchema)
        .exactOptional(),
      limitations: z.array(z.string()),
    })
    .strict(),
  [
    {
      when: "swift_string_literals",
      requires: "swift_string_literal_omissions",
      message: SWIFT_LITERALS_TOGETHER,
      path: "swift_string_literal_omissions",
    },
    {
      when: "swift_string_literal_omissions",
      requires: "swift_string_literals",
      message: SWIFT_LITERALS_TOGETHER,
    },
  ],
);

/** Strict analyzed-function dossier shared by provider and comparison boundaries. */
export type FunctionDossier = z.infer<typeof functionDossierSchema>;

/** A scoped reference selection cannot stand in for whole-function reference coverage. */
export const hasScopedFunctionReferences = (
  dossier: FunctionDossier,
): boolean =>
  dossier.scoped_coverage?.incoming_references !== undefined ||
  dossier.scoped_coverage?.outgoing_references !== undefined;

/** Strictly parse a complete provider-neutral function dossier. */
export const parseFunctionDossier = (
  value: JsonValue,
): Result<FunctionDossier, AnalysisOutputError> => {
  const parsed = functionDossierSchema.safeParse(value);
  return parsed.success
    ? ok(parsed.data)
    : err(
        new AnalysisOutputError(
          "analyze_function",
          "provider output did not match the dossier contract",
          { cause: parsed.error },
        ),
      );
};
