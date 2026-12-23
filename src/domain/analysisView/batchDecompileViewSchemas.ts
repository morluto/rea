import { z } from "zod";
import { committedProviderSchema } from "../analysisProfile.js";
import { analysisErrorRecoverySchema } from "../analysisErrorRecovery.js";
import {
  analysisErrorCategorySchema,
  analysisErrorCodeSchema,
  analysisErrorProjectionSchema,
  analysisErrorRemediationSchema,
  analysisErrorRetryClassSchema,
} from "../analysisErrorProjectionSchema.js";
import { digestSchema } from "../digests.js";
import { jsonValueSchema } from "../jsonValue.js";
import { pseudocodeAbsenceSchema } from "../native/pseudocodeAbsence.js";
import { providerSchema } from "../evidence.js";
import {
  batchItemLimitationsSchema,
  batchProcedureIdentitySchema,
} from "../native/batchDecompile.js";
import {
  artifactSchema,
  viewPageVariants,
  viewResultBaseFields,
} from "./analysisViewBase.js";
import { analysisTextPageItemSchema } from "./analysisViewText.js";

const offset = z.int().nonnegative().default(0);

const itemsRequestBaseShape = {
  kind: z.literal("batch-decompile"),
  collection: z.literal("items"),
  offset,
  limit: z.int().positive().default(64),
  where: z
    .strictObject({
      indices: z
        .array(z.int().nonnegative())
        .optional()
        .describe(
          "Exact zero-based positions in the original batch, which keep duplicate selectors distinct. Omitted selects all; [] selects none.",
        ),
      addresses: z
        .array(z.string())
        .optional()
        .describe(
          "Exact caller-selected symbols or addresses as submitted. Omitted selects all; [] selects none.",
        ),
      procedure_addresses: z
        .array(z.string())
        .optional()
        .describe(
          "Exact observed canonical entries. An item with unknown procedure identity never matches. Omitted selects all; [] selects none.",
        ),
      statuses: z
        .array(z.enum(["ok", "unavailable", "error"]))
        .optional()
        .describe("Item outcomes. Omitted selects all; [] selects none."),
    })
    .default({}),
  include_pseudocode: z
    .boolean()
    .default(false)
    .describe(
      "Opt into each selected successful item's complete pseudocode. Otherwise rows report pseudocode_code_units only.",
    ),
};

// detail-level: how much of each retained error object the caller asks to see, not what was examined.
const errorDetailSchema = z.enum(["complete", "compact"]).exactOptional();

const itemsRequestSchema = z.strictObject({
  ...itemsRequestBaseShape,
  error_detail: errorDetailSchema.describe(
    'Diagnostic detail for failed identity lookups and item errors. Omitted or "complete" returns exact retained error objects. "compact" keeps actionable error fields and operation provenance, omits verbose provider diagnostics, and references the item error when identity-lookup and decompile errors both record details.operation and match on every structured field except details.operation (and a matching details.refusal.operation); complete retained errors remain in the parent Evidence.',
  ),
});

const completeItemsRequestSchema = z.strictObject({
  ...itemsRequestBaseShape,
  error_detail: z.literal("complete").exactOptional(),
});

const compactItemsRequestSchema = z.strictObject({
  ...itemsRequestBaseShape,
  error_detail: z.literal("compact"),
});

const pseudocodeRequestBaseShape = {
  kind: z.literal("batch-decompile"),
  collection: z.literal("pseudocode"),
  index: z.int().nonnegative().describe("Exact item position from a row."),
  offset: offset.describe("UTF-16 code-unit offset into this item's text."),
  limit: z
    .int()
    .positive()
    .default(16_384)
    .describe(
      "UTF-16 code units in this page. A page size only: coverage reports the complete body and the next offset.",
    ),
};

const pseudocodeRequestSchema = z.strictObject({
  ...pseudocodeRequestBaseShape,
  error_detail: errorDetailSchema.describe(
    'Diagnostic detail for failed identity or label lookups on this item\'s procedure field. Omitted or "complete" returns exact retained error objects; "compact" omits verbose provider diagnostics while keeping actionable error fields and operation provenance.',
  ),
});

const completePseudocodeRequestSchema = z.strictObject({
  ...pseudocodeRequestBaseShape,
  error_detail: z.literal("complete").exactOptional(),
});

const compactPseudocodeRequestSchema = z.strictObject({
  ...pseudocodeRequestBaseShape,
  error_detail: z.literal("compact"),
});

export const batchDecompileViewRequestSchema = z.discriminatedUnion(
  "collection",
  [itemsRequestSchema, pseudocodeRequestSchema],
);

export type BatchDecompileViewRequest = z.output<
  typeof batchDecompileViewRequestSchema
>;

const itemPosition = {
  index: z.int().nonnegative().describe("Position in the original batch."),
  address: z.string().describe("Original caller-selected symbol or address."),
};

const itemIdentity = {
  ...itemPosition,
  procedure: batchProcedureIdentitySchema,
};

export const compactBatchErrorSchema = z.strictObject({
  projection: z.literal("compact"),
  code: analysisErrorCodeSchema,
  category: analysisErrorCategorySchema,
  message: z.string().min(1),
  retryable: z.boolean(),
  retry_class: analysisErrorRetryClassSchema.exactOptional(),
  remediation: analysisErrorRemediationSchema,
  recovery: analysisErrorRecoverySchema.exactOptional(),
  details: z.record(z.string(), jsonValueSchema).exactOptional(),
  omitted_detail_keys: z
    .array(z.string().min(1))
    .min(1)
    .exactOptional()
    .describe(
      "Diagnostic detail keys omitted from this compact view; complete retained error details stay in parent_evidence_id or items with error_detail complete.",
    ),
  complete_error_in_parent: z
    .literal(true)
    .exactOptional()
    .describe(
      "Present when diagnostic detail keys were omitted; read the complete retained error from parent_evidence_id or items with error_detail complete.",
    ),
});

export const matchingProcedureErrorSchema = z.strictObject({
  projection: z.literal("matches-item-error-except-operation"),
  code: analysisErrorCodeSchema,
  category: analysisErrorCategorySchema,
  operation: z
    .string()
    .min(1)
    .describe(
      "Operation recorded on the retained procedure lookup error, kept separate from the item error's operation.",
    ),
  provider_id: z
    .string()
    .min(1)
    .exactOptional()
    .describe("Provider ID recorded on the retained procedure lookup error."),
  complete_error_in_parent: z
    .literal(true)
    .describe(
      "Every structured field of the retained procedure lookup error matched the item error except details.operation (and a matching details.refusal.operation). Both independent error objects remain in parent_evidence_id and in items with error_detail complete.",
    ),
});

export const compactResolvedProcedureSchema = z.strictObject({
  status: z.literal("resolved"),
  address: z.string().min(1).describe("Observed canonical procedure entry."),
  name: z
    .string()
    .nullable()
    .describe("Provider's entry label, or null when unavailable."),
  name_error: compactBatchErrorSchema.exactOptional(),
});

export const standaloneCompactProcedureSchema = z.discriminatedUnion("status", [
  compactResolvedProcedureSchema,
  z.strictObject({
    status: z.literal("unknown"),
    error: compactBatchErrorSchema,
  }),
]);

export const errorItemCompactProcedureSchema = z.discriminatedUnion("status", [
  compactResolvedProcedureSchema,
  z.strictObject({
    status: z.literal("unknown"),
    error: z.discriminatedUnion("projection", [
      compactBatchErrorSchema,
      matchingProcedureErrorSchema,
    ]),
  }),
]);

const okRow = z.strictObject({
  ...itemIdentity,
  status: z.literal("ok"),
  pseudocode_code_units: z.int().positive(),
  pseudocode: z.string().min(1).exactOptional(),
  limitations: batchItemLimitationsSchema,
});
const unavailableRow = z.strictObject({
  ...itemIdentity,
  status: z.literal("unavailable"),
  reason: z.literal("no_pseudocode"),
  pseudocode_absence: pseudocodeAbsenceSchema.exactOptional(),
  limitations: batchItemLimitationsSchema,
});
const errorRow = z.strictObject({
  ...itemIdentity,
  status: z.literal("error"),
  error: analysisErrorProjectionSchema,
  limitations: batchItemLimitationsSchema,
});

export const batchDecompileRowSchema = z.discriminatedUnion("status", [
  okRow,
  unavailableRow,
  errorRow,
]);
export const compactBatchDecompileRowSchema = z.discriminatedUnion("status", [
  okRow.extend({ procedure: standaloneCompactProcedureSchema }),
  unavailableRow.extend({ procedure: standaloneCompactProcedureSchema }),
  errorRow.extend({
    procedure: errorItemCompactProcedureSchema,
    error: compactBatchErrorSchema,
  }),
]);

const batchDecompileViewContextSchema = z.strictObject({
  batch: z.strictObject({
    total: z.int().nonnegative(),
    succeeded: z.int().nonnegative(),
    failed: z.int().nonnegative(),
    remaining: z.int().nonnegative().nullable(),
  }),
  source_provider: providerSchema.nullable(),
  source_analysis_profile_digest: digestSchema.nullable(),
  decompiling_provider: committedProviderSchema
    .nullable()
    .describe(
      "Provider committed by the batch's upstream analysis profile, or null when the parent records none.",
    ),
});

export const batchDecompileSummarySchema =
  batchDecompileViewContextSchema.extend({
    procedures: z.strictObject({
      distinct_resolved: z.int().nonnegative(),
      unknown_identity: z.int().nonnegative(),
      label_unavailable: z
        .int()
        .nonnegative()
        .describe(
          "Resolved items whose entry label is null, whether the provider had none or its lookup failed.",
        ),
    }),
    pseudocode: z.strictObject({
      code_units: z.int().nonnegative(),
      largest: z
        .strictObject({
          index: z.int().nonnegative(),
          code_units: z.int().positive(),
        })
        .nullable(),
    }),
    limitation_count: z.int().nonnegative(),
  });

const pseudocodeItem = z.strictObject({
  ...itemIdentity,
  ...analysisTextPageItemSchema.shape,
  pseudocode_code_units: z.int().positive(),
});

const batchDecompilePage = {
  ...viewResultBaseFields,
  ...batchDecompileViewContextSchema.shape,
  kind: z.literal("batch-decompile"),
  artifact: artifactSchema.nullable(),
  parent_operation: z.literal("batch_decompile"),
};
export const batchDecompileViewResultSchema = viewPageVariants(
  z.literal("batch-decompile"),
  z.strictObject({
    ...batchDecompilePage,
    view: completeItemsRequestSchema,
    items: z.array(batchDecompileRowSchema),
  }),
  z.strictObject({
    ...batchDecompilePage,
    view: compactItemsRequestSchema,
    items: z.array(compactBatchDecompileRowSchema),
  }),
  z.strictObject({
    ...batchDecompilePage,
    view: completePseudocodeRequestSchema,
    item: pseudocodeItem,
  }),
  z.strictObject({
    ...batchDecompilePage,
    view: compactPseudocodeRequestSchema,
    item: pseudocodeItem.extend({
      procedure: standaloneCompactProcedureSchema,
    }),
  }),
);
