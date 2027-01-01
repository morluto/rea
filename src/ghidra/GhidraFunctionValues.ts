import { GHIDRA_FUNCTION_OPERATIONS } from "./GhidraFunctionOperations.js";
import { nativeAddressObservationSchema } from "../domain/native/nativeAddress.js";
import { addressDistance } from "../domain/native/addressCoordinate.js";
import {
  referenceRangeSize,
  validateReferenceRange,
} from "../domain/native/procedureReferences.js";
import { procedureInfoSchema } from "../domain/native/procedureInfo.js";
import { nativeSymbolMetadataSchema } from "../domain/native/nativeSymbol.js";
import { unavailableNativeFactSchema } from "../domain/native/nativeFactAvailability.js";
import { z } from "zod";
import {
  ghidraNativeApiBoundary,
  ghidraNativeValueFlow,
} from "./GhidraNativeAnalysisValues.js";
import {
  nativeFunctionAnnotationsInputSchema,
  nativeFunctionAnnotationsSchema,
} from "../domain/native/nativeFunctionAnnotations.js";
import {
  nativeDataTypeDefinitionsInputSchema,
  nativeDataTypeDefinitionsSchema,
  nativeDataTypeSchema,
  NATIVE_DATA_TYPE_SELECTOR_RULE,
} from "../domain/native/nativeDataType.js";
import {
  nativeDataTypeReferencesSchema,
  nativeTypeReferenceCursorSchema,
} from "../domain/native/nativeDataTypeReferences.js";
import {
  DEFAULT_NATIVE_TYPE_REFERENCE_MAX_FUNCTIONS,
  DEFAULT_NATIVE_TYPE_REFERENCE_MAX_REFERENCES,
  DEFAULT_NATIVE_TYPE_REFERENCE_PAGE,
  MAXIMUM_NATIVE_TYPE_REFERENCE_MAX_FUNCTIONS,
  MAXIMUM_NATIVE_TYPE_REFERENCE_MAX_REFERENCES,
  MAXIMUM_NATIVE_TYPE_REFERENCE_PAGE,
} from "../domain/analysisResourceLimits.js";
import {
  nativeInstructionSchema,
  nativeCallTargetsSchema,
} from "../domain/native/nativeInstruction.js";
import { attributeNativeReferenceTarget } from "../domain/native/nativeReferenceMmio.js";
import { isCortexMLanguageId } from "./GhidraLanguageIds.js";

import {
  type AnalysisInputError,
  AnalysisOutputError,
} from "../domain/analysisErrorCore.js";
import {
  functionDossierLimitationCodeSchema,
  functionInstructionWindowSchema,
  functionDossierSchema,
} from "../domain/native/functionDossier.js";
import {
  availableReferenceKindSchema,
  unresolvedCallSchema,
} from "../domain/native/nativeReference.js";
import {
  swiftSmallStringLiteralSchema,
  swiftLargeStringLiteralSchema,
  swiftSmallStringLiteralOmissionSchema,
  swiftLargeStringLiteralOmissionSchema,
} from "../domain/native/swiftStringLiteral.js";
import { ownedJsonObjectSchema, type JsonValue } from "../domain/jsonValue.js";
import type { EvidenceLocation } from "../domain/evidence.js";
import {
  relationshipCoverageSchema,
  type RelationshipCoverage,
} from "../domain/relationshipCoverage.js";
import { err, ok, type Result } from "../domain/result.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { outputContractDiagnostics } from "../domain/native/nativeProviderOutput.js";
import {
  ghidraIdentifierSchema,
  ghidraInputAddressSchema,
  ghidraFunctionClassificationSchema as classification,
  ghidraFunctionBodySchema as ghidraFunctionBody,
  ghidraProcedureBodyEntryAgrees,
  ghidraProcedureIdentitySchema as procedureIdentity,
  ghidraFunctionIdentitySchema as dossierProcedureIdentity,
} from "./GhidraInventoryValues.js";

export type GhidraFunctionOperation =
  (typeof GHIDRA_FUNCTION_OPERATIONS)[number];

const operationSet: ReadonlySet<string> = new Set(GHIDRA_FUNCTION_OPERATIONS);

export const isGhidraFunctionOperation = (
  operation: string,
): operation is GhidraFunctionOperation => operationSet.has(operation);

const document = ghidraIdentifierSchema.nullable().default(null);
const procedure = ghidraIdentifierSchema;
const directProcedure = { document, procedure };

const inputSchemas = {
  annotate_native_function: nativeFunctionAnnotationsInputSchema,
  define_native_data_types: nativeDataTypeDefinitionsInputSchema,
  inspect_native_data_type: z
    .object({
      document,
      type: z.string().min(1).nullable().default(null),
      address: ghidraInputAddressSchema.nullable().default(null),
    })
    .strict()
    .refine(
      (value) => (value.type === null) !== (value.address === null),
      NATIVE_DATA_TYPE_SELECTOR_RULE,
    ),
  find_native_type_references: z
    .object({
      document,
      type: z.string().min(1),
      field: z.string().min(1).nullable().default(null),
      procedure: ghidraIdentifierSchema.nullable().default(null),
      discover_types: z.boolean().default(false),
      max_functions: z
        .int()
        .min(1)
        .max(MAXIMUM_NATIVE_TYPE_REFERENCE_MAX_FUNCTIONS)
        .default(DEFAULT_NATIVE_TYPE_REFERENCE_MAX_FUNCTIONS),
      max_references: z
        .int()
        .min(1)
        .max(MAXIMUM_NATIVE_TYPE_REFERENCE_MAX_REFERENCES)
        .default(DEFAULT_NATIVE_TYPE_REFERENCE_MAX_REFERENCES),
      limit: z
        .int()
        .min(1)
        .max(MAXIMUM_NATIVE_TYPE_REFERENCE_PAGE)
        .default(DEFAULT_NATIVE_TYPE_REFERENCE_PAGE),
      cursor: nativeTypeReferenceCursorSchema.nullable().default(null),
    })
    .strict(),
  inspect_native_instruction: z
    .object({ document, address: ghidraInputAddressSchema })
    .strict(),
  resolve_native_call_targets: z
    .object({ document, address: ghidraInputAddressSchema })
    .strict(),
  analyze_function: z.object({ procedure }).strict(),
  procedure_assembly: z.object(directProcedure).strict(),
  procedure_callees: z.object(directProcedure).strict(),
  procedure_callers: z.object(directProcedure).strict(),
  procedure_info: z.object(directProcedure).strict(),
  procedure_pseudo_code: z.object(directProcedure).strict(),
  read_function_instructions: z.object(directProcedure).strict(),
  procedure_references: z
    .object({
      ...directProcedure,
      direction: z.enum(["incoming", "outgoing"]).default("outgoing"),
      size: referenceRangeSize,
    })
    .strict()
    .superRefine(validateReferenceRange),
  xrefs: z.object({ document, address: ghidraInputAddressSchema }).strict(),
} satisfies Readonly<Record<GhidraFunctionOperation, z.ZodType>>;

export const parseGhidraFunctionInput = (
  operation: GhidraFunctionOperation,
  value: Readonly<Record<string, JsonValue>>,
): Result<Readonly<Record<string, JsonValue>>, AnalysisInputError> => {
  const parsed = inputSchemas[operation].safeParse(value);
  return parsed.success
    ? ok(
        ownedJsonObjectSchema.parse(
          Object.fromEntries(
            Object.entries(parsed.data).filter(
              ([, value]) => value !== undefined,
            ),
          ),
        ),
      )
    : err(
        analysisInputErrorFromIssues(operation, parsed.error.issues, value, {
          cause: parsed.error,
          schema: inputSchemas[operation],
        }),
      );
};

const localVariable = z
  .object({
    description: z.string(),
    provenance: z.literal("ghidra-function-database"),
  })
  .strict();
const referenceKind = availableReferenceKindSchema.safeExtend({
  provenance: z.literal("ghidra-reference-manager"),
  type: z.string().min(1),
});
const referenceEdge = z
  .object({
    source_address: nativeAddressObservationSchema,
    target_address: nativeAddressObservationSchema,
    source_procedure: procedureIdentity.nullable(),
    target_procedure: procedureIdentity.nullable(),
    kind: referenceKind,
  })
  .strict();
const nonFunctionTarget = z.strictObject({
  address: nativeAddressObservationSchema,
  name: z.string().min(1),
  symbol: nativeSymbolMetadataSchema.nullable(),
  classification: z.null(),
  body: unavailableNativeFactSchema,
});
const procedureReferences = z
  .object({
    procedure: z.union([procedureIdentity, nonFunctionTarget]),
    direction: z.enum(["incoming", "outgoing"]),
    references: z.array(referenceEdge),
    reference_kinds_available: z.boolean(),
    unresolved_calls: z.array(
      z.strictObject({
        address: nativeAddressObservationSchema,
        reason: z.string(),
      }),
    ),
    range: z
      .strictObject({
        start: nativeAddressObservationSchema,
        end: nativeAddressObservationSchema,
      })
      .exactOptional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.range === undefined) return;
    const { start, end } = value.range;
    const inRange = (address: string) =>
      addressDistance(start, address) !== null &&
      addressDistance(address, end) !== null;
    if (
      value.direction !== "incoming" ||
      !inRange(value.procedure.address) ||
      !value.references.every(({ target_address }) => inRange(target_address))
    )
      context.addIssue({
        code: "custom",
        path: ["range"],
        message: "References do not match the selected range",
      });
  });
const procedureInfo = procedureInfoSchema
  .safeExtend({
    name: z.string().min(1),
    entrypoint: nativeAddressObservationSchema,
    length: z.int().min(0),
    locals: z.array(localVariable),
    classification,
    body: ghidraFunctionBody,
  })
  .strict()
  .superRefine((value, context) => {
    if (
      !ghidraProcedureBodyEntryAgrees(
        value.body,
        value.entrypoint,
        value.classification.external,
      ) ||
      value.length !== value.body.total_bytes
    )
      context.addIssue({
        code: "custom",
        message: "Ghidra function body disagrees with entry point or length",
        params: { constraint: "body-matches-entry-and-length" },
      });
  });

const dossierReferenceEdge =
  functionDossierSchema.shape.incoming_references.element.extend({
    source_address: nativeAddressObservationSchema,
    target_address: nativeAddressObservationSchema,
    source_procedure: dossierProcedureIdentity.nullable(),
    target_procedure: dossierProcedureIdentity.nullable(),
    kind: referenceKind,
  });

const ghidraFunctionDossier = functionDossierSchema
  .safeExtend({
    procedure: dossierProcedureIdentity.safeExtend({
      signature: functionDossierSchema.shape.procedure.shape.signature,
      locals: z.array(localVariable),
    }),
    comments: z.array(
      functionDossierSchema.shape.comments.element.extend({
        address: nativeAddressObservationSchema,
      }),
    ),
    callers: z.array(dossierProcedureIdentity),
    callees: z.array(dossierProcedureIdentity),
    incoming_references: z.array(dossierReferenceEdge),
    outgoing_references: z.array(dossierReferenceEdge),
    unresolved_calls: z
      .array(
        unresolvedCallSchema.extend({
          address: nativeAddressObservationSchema,
        }),
      )
      .exactOptional(),
    referenced_strings: z.array(
      functionDossierSchema.shape.referenced_strings.element.extend({
        address: nativeAddressObservationSchema,
        source_address: nativeAddressObservationSchema,
      }),
    ),
    referenced_names: z.array(
      functionDossierSchema.shape.referenced_names.element.extend({
        address: nativeAddressObservationSchema,
        source_address: nativeAddressObservationSchema,
      }),
    ),
    swift_string_literals: z
      .array(
        z.discriminatedUnion("representation", [
          swiftSmallStringLiteralSchema.extend({
            source_address: nativeAddressObservationSchema,
          }),
          swiftLargeStringLiteralSchema.extend({
            source_address: nativeAddressObservationSchema,
            address: nativeAddressObservationSchema,
          }),
        ]),
      )
      .exactOptional(),
    swift_string_literal_omissions: z
      .array(
        z.discriminatedUnion("representation", [
          swiftSmallStringLiteralOmissionSchema.extend({
            source_address: nativeAddressObservationSchema,
          }),
          swiftLargeStringLiteralOmissionSchema.extend({
            source_address: nativeAddressObservationSchema,
            address: nativeAddressObservationSchema,
          }),
        ]),
      )
      .exactOptional(),
    basic_blocks: z.array(
      functionDossierSchema.shape.basic_blocks.element.extend({
        start: nativeAddressObservationSchema,
        end: nativeAddressObservationSchema,
        successors: z.array(nativeAddressObservationSchema),
      }),
    ),
    native_api: ghidraNativeApiBoundary,
    native_value_flow: ghidraNativeValueFlow,
    limitation_codes: z.array(functionDossierLimitationCodeSchema),
  })
  .strict()
  .superRefine((value, context) => {
    const codes = new Set(value.limitation_codes);
    if (
      value.limitations.length === 0 ||
      !codes.has("unresolved_computed_or_indirect_flows") ||
      !codes.has("provider_specific_representations")
    )
      context.addIssue({
        code: "custom",
        message: "Ghidra dossier omitted required uncertainty limitations",
        params: { constraint: "uncertainty-declared" },
      });
  });
const ghidraFunctionInstructionWindow = functionInstructionWindowSchema
  .extend({ procedure: procedureIdentity })
  .strict();

const ghidraInstruction = nativeInstructionSchema
  .superRefine((value, context) => {
    if (
      (value.status === "not-instruction-boundary") !==
      (value.containing_instruction !== undefined)
    )
      context.addIssue({
        code: "custom",
        path: ["containing_instruction"],
        message:
          "Ghidra instruction containment must match the reported status",
      });
    if ((value.status === "data") !== (value.containing_data !== undefined))
      context.addIssue({
        code: "custom",
        path: ["containing_data"],
        message: "Ghidra data containment must match the reported status",
      });
    const data = value.containing_data;
    if (data !== undefined) {
      const distance = addressDistance(data.address, value.address);
      if (distance === null || distance >= data.length)
        context.addIssue({
          code: "custom",
          path: ["containing_data", "address"],
          message:
            "Ghidra containing data must enclose the queried byte in the same address space",
        });
    }
    const containing = value.containing_instruction;
    if (containing !== undefined) {
      const distance = addressDistance(containing.address, value.address);
      if (distance === null || distance === 0 || distance >= containing.length)
        context.addIssue({
          code: "custom",
          path: ["containing_instruction", "address"],
          message:
            "Ghidra containing instruction must enclose the queried byte in the same address space",
        });
    }
  })
  .transform((instruction) => {
    // Attribution is derived here only. A raw provider `mmio` is dropped
    // first so it can never pass through on an unattributed reference.
    const attribute = (reference: (typeof instruction.references)[number]) => {
      const { mmio: _providerMmio, ...provider } = reference;
      const mmio = attributeNativeReferenceTarget(
        isCortexMLanguageId(instruction.architecture),
        reference.target_address,
      );
      return mmio === undefined ? provider : { ...provider, mmio };
    };
    return {
      ...instruction,
      references: instruction.references.map(attribute),
      ...(instruction.incoming_references
        ? {
            incoming_references: instruction.incoming_references.map(attribute),
          }
        : {}),
    };
  });

const resultSchemas = {
  annotate_native_function: nativeFunctionAnnotationsSchema.safeExtend({
    dossier: ghidraFunctionDossier,
  }),
  analyze_function: ghidraFunctionDossier,
  procedure_assembly: z.string(),
  procedure_callees: z.array(nativeAddressObservationSchema),
  procedure_callers: z.array(nativeAddressObservationSchema),
  procedure_info: procedureInfo,
  procedure_pseudo_code: z.string().nullable(),
  read_function_instructions: ghidraFunctionInstructionWindow,
  inspect_native_instruction: ghidraInstruction,
  define_native_data_types: nativeDataTypeDefinitionsSchema,
  inspect_native_data_type: nativeDataTypeSchema,
  find_native_type_references: nativeDataTypeReferencesSchema,
  resolve_native_call_targets: nativeCallTargetsSchema,
  procedure_references: procedureReferences,
  xrefs: z.array(nativeAddressObservationSchema),
} satisfies Readonly<Record<GhidraFunctionOperation, z.ZodType>>;

const functionBoundaryObservationOperations: ReadonlySet<GhidraFunctionOperation> =
  new Set([
    "analyze_function",
    "procedure_assembly",
    "procedure_callees",
    "procedure_callers",
    "procedure_info",
    "procedure_pseudo_code",
    "procedure_references",
    "read_function_instructions",
  ]);

const functionObservationEnvelope = z.strictObject({
  value: z.unknown(),
  limitations: z.array(z.string()),
  cache_policy: z.literal("live").exactOptional(),
  relationship_coverage: relationshipCoverageSchema.exactOptional(),
  selection: z
    .strictObject({
      file_offset: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
      mapped_address: nativeAddressObservationSchema,
      procedure_address: nativeAddressObservationSchema,
    })
    .exactOptional(),
});

export interface ParsedGhidraFunctionResult {
  readonly value: JsonValue;
  readonly rawResult?: JsonValue;
  readonly cachePolicy?: "live";
  readonly limitations: readonly string[];
  readonly locations?: readonly EvidenceLocation[];
  readonly relationshipCoverage?: RelationshipCoverage;
}

export const parseGhidraFunctionResult = (
  operation: GhidraFunctionOperation,
  value: JsonValue,
): Result<ParsedGhidraFunctionResult, AnalysisOutputError> => {
  let observation: {
    readonly value: unknown;
    readonly limitations: readonly string[];
    readonly cache_policy?: "live";
    readonly relationship_coverage?: RelationshipCoverage;
    readonly selection?: z.infer<
      typeof functionObservationEnvelope
    >["selection"];
  };
  if (functionBoundaryObservationOperations.has(operation)) {
    const envelope = functionObservationEnvelope.safeParse(value);
    if (
      !envelope.success ||
      (operation !== "analyze_function" &&
        envelope.data.cache_policy !== undefined) ||
      (operation !== "analyze_function" &&
        operation !== "procedure_callers" &&
        operation !== "procedure_callees" &&
        envelope.data.relationship_coverage !== undefined) ||
      (operation !== "procedure_pseudo_code" &&
        envelope.data.selection !== undefined)
    )
      return err(
        new AnalysisOutputError(
          operation,
          "Ghidra bridge returned an invalid function observation envelope for this operation",
          envelope.success
            ? undefined
            : {
                cause: envelope.error,
                diagnostics: outputContractDiagnostics(envelope.error, value),
              },
        ),
      );
    observation = envelope.data;
  } else {
    observation = { value, limitations: [] };
  }
  const parsed = resultSchemas[operation].safeParse(observation.value);
  return parsed.success
    ? ok({
        value: parsed.data as JsonValue,
        limitations: observation.limitations,
        ...(observation.cache_policy === undefined
          ? {}
          : { cachePolicy: observation.cache_policy }),
        ...(observation.relationship_coverage === undefined
          ? {}
          : { relationshipCoverage: observation.relationship_coverage }),
        ...(observation.selection === undefined
          ? {}
          : {
              rawResult: value,
              locations: [
                {
                  kind: "file-offset" as const,
                  offset: observation.selection.file_offset,
                },
                {
                  kind: "address" as const,
                  address: observation.selection.mapped_address,
                },
                {
                  kind: "address" as const,
                  address: observation.selection.procedure_address,
                },
              ],
            }),
      })
    : err(
        new AnalysisOutputError(
          operation,
          "Ghidra bridge output did not match the function-analysis contract",
          {
            cause: parsed.error,
            diagnostics: outputContractDiagnostics(
              parsed.error,
              observation.value,
            ),
          },
        ),
      );
};
