import { z } from "zod";
import {
  committedProviderSchema,
  type CommittedProviderIdentity,
} from "../analysisProfile.js";
import type { AnalysisErrorProjection } from "../analysisErrorProjection.js";
import { analysisErrorRecoverySchema } from "../analysisErrorRecovery.js";
import {
  analysisErrorCategorySchema,
  analysisErrorCodeSchema,
  analysisErrorProjectionSchema,
  analysisErrorRemediationSchema,
  analysisErrorRetryClassSchema,
  analysisErrorRetrySchema,
} from "../analysisErrorProjectionSchema.js";
import { serializeCanonicalValue } from "../canonicalDigest.js";
import { digestSchema } from "../digests.js";
import { jsonValueSchema, type JsonValue } from "../jsonValue.js";
import { isRecord } from "../../kernel/isRecord.js";
import { pseudocodeAbsenceSchema } from "../native/pseudocodeAbsence.js";
import { providerSchema } from "../evidence.js";
import {
  batchDecompileResultSchema,
  batchItemLimitationsSchema,
  batchProcedureIdentitySchema,
  type BatchDecompileItem,
  type BatchDecompileResult,
  type BatchProcedureIdentity,
} from "../native/batchDecompile.js";
import { ok } from "../result.js";
import {
  boundedViewLimitations,
  boundedViewMessages,
  completeWithinViewCoverage,
  pageViewCoverage,
} from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  analysisTextPage,
  analysisTextPageItemSchema,
} from "./analysisViewText.js";
import { selectViewRows, filterSet } from "./selectViewRows.js";

const OPERATION = "batch_decompile" as const;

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

/** Select rows of a completed batch or page one retained pseudocode body. */
export const batchDecompileViewRequestSchema = z.discriminatedUnion(
  "collection",
  [itemsRequestSchema, pseudocodeRequestSchema],
);

type BatchDecompileViewRequest = z.output<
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

const compactBatchErrorSchema = z.strictObject({
  projection: z.literal("compact"),
  code: analysisErrorCodeSchema,
  category: analysisErrorCategorySchema,
  message: z.string().min(1),
  retryable: z.boolean(),
  retry_class: analysisErrorRetryClassSchema.exactOptional(),
  retry: analysisErrorRetrySchema.exactOptional(),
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

const matchingProcedureErrorSchema = z.strictObject({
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

const compactResolvedProcedureSchema = z.strictObject({
  status: z.literal("resolved"),
  address: z.string().min(1).describe("Observed canonical procedure entry."),
  name: z
    .string()
    .nullable()
    .describe("Provider's entry label, or null when unavailable."),
  name_error: compactBatchErrorSchema.exactOptional(),
});

const standaloneCompactProcedureSchema = z.discriminatedUnion("status", [
  compactResolvedProcedureSchema,
  z.strictObject({
    status: z.literal("unknown"),
    error: compactBatchErrorSchema,
  }),
]);

const errorItemCompactProcedureSchema = z.discriminatedUnion("status", [
  compactResolvedProcedureSchema,
  z.strictObject({
    status: z.literal("unknown"),
    error: z.discriminatedUnion("projection", [
      compactBatchErrorSchema,
      matchingProcedureErrorSchema,
    ]),
  }),
]);

const batchDecompileRowSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...itemIdentity,
    status: z.literal("ok"),
    pseudocode_code_units: z.int().positive(),
    pseudocode: z.string().min(1).exactOptional(),
    limitations: batchItemLimitationsSchema,
  }),
  z.strictObject({
    ...itemIdentity,
    status: z.literal("unavailable"),
    reason: z.literal("no_pseudocode"),
    pseudocode_absence: pseudocodeAbsenceSchema.exactOptional(),
    limitations: batchItemLimitationsSchema,
  }),
  z.strictObject({
    ...itemIdentity,
    status: z.literal("error"),
    error: analysisErrorProjectionSchema,
    limitations: batchItemLimitationsSchema,
  }),
]);

const compactBatchDecompileRowSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...itemPosition,
    procedure: standaloneCompactProcedureSchema,
    status: z.literal("ok"),
    pseudocode_code_units: z.int().positive(),
    pseudocode: z.string().min(1).exactOptional(),
    limitations: batchItemLimitationsSchema,
  }),
  z.strictObject({
    ...itemPosition,
    procedure: standaloneCompactProcedureSchema,
    status: z.literal("unavailable"),
    reason: z.literal("no_pseudocode"),
    pseudocode_absence: pseudocodeAbsenceSchema.exactOptional(),
    limitations: batchItemLimitationsSchema,
  }),
  z.strictObject({
    ...itemPosition,
    procedure: errorItemCompactProcedureSchema,
    status: z.literal("error"),
    error: compactBatchErrorSchema,
    limitations: batchItemLimitationsSchema,
  }),
]);

/**
 * Producer counts and identities repeated with every view, so one selected row
 * stays traceable to its batch and to the provider that decompiled it.
 */
export const batchDecompileViewContextSchema = z.strictObject({
  batch: z.strictObject({
    total: z.int().nonnegative(),
    succeeded: z.int().nonnegative(),
    failed: z.int().nonnegative(),
  }),
  source_provider: providerSchema.nullable(),
  source_analysis_profile_digest: digestSchema.nullable(),
  decompiling_provider: committedProviderSchema
    .nullable()
    .describe(
      "Provider committed by the batch's upstream analysis profile, or null when the parent records none.",
    ),
});

/** Summary context adds the facts an analyst needs to choose what to read. */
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

/** Each collection's request bound to its own rows, so a reply cannot mix them. */
export const batchDecompileViewCollections = {
  items: {
    request: completeItemsRequestSchema,
    rows: z.array(batchDecompileRowSchema),
    compactRequest: compactItemsRequestSchema,
    compactRows: z.array(compactBatchDecompileRowSchema),
  },
  pseudocode: {
    request: completePseudocodeRequestSchema,
    item: z.strictObject({
      ...itemIdentity,
      ...analysisTextPageItemSchema.shape,
      pseudocode_code_units: z.int().positive(),
    }),
    compactRequest: compactPseudocodeRequestSchema,
    compactItem: z.strictObject({
      ...itemPosition,
      procedure: standaloneCompactProcedureSchema,
      ...analysisTextPageItemSchema.shape,
      pseudocode_code_units: z.int().positive(),
    }),
  },
} as const;

const checkedBatch = createAnalysisViewResultReader(batchDecompileResultSchema);

const upstreamProfileSchema = z.object({
  upstream_analysis_profile: z.object({ provider: committedProviderSchema }),
});

/** A composed batch's Evidence provider is the workflow; its profile names the decompiler. */
const decompilingProvider = (
  parent: AnalysisViewParent,
): CommittedProviderIdentity | null => {
  const parsed = upstreamProfileSchema.safeParse(
    parent.analysisProfile?.parameters,
  );
  return parsed.success ? parsed.data.upstream_analysis_profile.provider : null;
};

const batchContext = (
  parent: AnalysisViewParent,
  { total, succeeded, failed }: BatchDecompileResult,
) => ({
  batch: { total, succeeded, failed },
  source_provider: parent.provider ?? null,
  source_analysis_profile_digest: parent.analysisProfile?.digest ?? null,
  decompiling_provider: decompilingProvider(parent),
});

const summarizeBatch = (items: readonly BatchDecompileItem[]) => {
  const resolved = new Set<string>();
  let unknownIdentity = 0;
  let labelUnavailable = 0;
  let codeUnits = 0;
  let largest: { index: number; code_units: number } | null = null;
  for (const [index, item] of items.entries()) {
    if (item.procedure.status === "unknown") unknownIdentity++;
    else {
      resolved.add(item.procedure.address);
      // Null covers an answer without a label and a failed label lookup alike.
      if (item.procedure.name === null) labelUnavailable++;
    }
    if (item.status !== "ok") continue;
    codeUnits += item.pseudocode.length;
    if (largest === null || item.pseudocode.length > largest.code_units)
      largest = { index, code_units: item.pseudocode.length };
  }
  return {
    procedures: {
      distinct_resolved: resolved.size,
      unknown_identity: unknownIdentity,
      label_unavailable: labelUnavailable,
    },
    pseudocode: { code_units: codeUnits, largest },
  };
};

const COMPACT_OMITTED_DETAIL_KEYS = new Set<string>([
  "diagnostics",
  "provider_diagnostics",
  "captured_output",
  "cleanup_history",
  "cleanup_report",
  "secondary_failures",
  "partial_observation",
  "completed_observation",
  "argument_observations",
]);

const nonEmptyDetailString = (
  error: AnalysisErrorProjection,
  key: "operation" | "provider_id",
): string | undefined => {
  const value = error.details?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

const errorWithoutOperation = (
  error: AnalysisErrorProjection,
  operation: string,
): Readonly<Record<string, JsonValue>> | undefined => {
  if (error.details === undefined) return undefined;
  const { operation: _operation, ...restDetails } = error.details;
  let normalizedDetails: Readonly<Record<string, JsonValue>> = restDetails;
  if (isRecord(restDetails.refusal) && "operation" in restDetails.refusal) {
    if (restDetails.refusal.operation !== operation) return undefined;
    const { operation: _refusalOperation, ...restRefusal } =
      restDetails.refusal;
    normalizedDetails = { ...restDetails, refusal: restRefusal };
  }
  const { details: _details, ...topLevel } = error;
  return Object.keys(normalizedDetails).length === 0
    ? topLevel
    : { ...topLevel, details: normalizedDetails };
};

/**
 * Returns the lookup error's recorded operation only when both complete
 * retained errors carry non-empty `details.operation`, any recorded
 * `details.refusal.operation` agrees with its enclosing `details.operation`,
 * and every other structured field matches canonically. Never infers
 * equivalence from text alone.
 */
const matchingLookupOperation = (
  lookupError: AnalysisErrorProjection,
  decompileError: AnalysisErrorProjection,
): string | undefined => {
  const lookupOperation = nonEmptyDetailString(lookupError, "operation");
  const decompileOperation = nonEmptyDetailString(decompileError, "operation");
  if (lookupOperation === undefined || decompileOperation === undefined)
    return undefined;
  const normalizedLookup = errorWithoutOperation(lookupError, lookupOperation);
  const normalizedDecompile = errorWithoutOperation(
    decompileError,
    decompileOperation,
  );
  if (normalizedLookup === undefined || normalizedDecompile === undefined)
    return undefined;
  const lookupCanonical = serializeCanonicalValue(normalizedLookup);
  const decompileCanonical = serializeCanonicalValue(normalizedDecompile);
  return lookupCanonical !== undefined && lookupCanonical === decompileCanonical
    ? lookupOperation
    : undefined;
};

const compactBatchError = (
  error: AnalysisErrorProjection,
): z.output<typeof compactBatchErrorSchema> => {
  const retainedDetails: Record<string, JsonValue> = {};
  const omittedDetailKeys: string[] = [];
  if (error.details !== undefined) {
    for (const [key, value] of Object.entries(error.details)) {
      if (COMPACT_OMITTED_DETAIL_KEYS.has(key)) {
        omittedDetailKeys.push(key);
        continue;
      }
      retainedDetails[key] = value;
    }
  }
  omittedDetailKeys.sort();
  return {
    projection: "compact",
    code: error.code,
    category: error.category,
    message: error.message,
    retryable: error.retryable,
    ...(error.retry_class === undefined
      ? {}
      : { retry_class: error.retry_class }),
    ...(error.retry === undefined ? {} : { retry: error.retry }),
    remediation: error.remediation,
    ...(error.recovery === undefined ? {} : { recovery: error.recovery }),
    ...(Object.keys(retainedDetails).length === 0
      ? {}
      : { details: retainedDetails }),
    ...(omittedDetailKeys.length === 0
      ? {}
      : {
          omitted_detail_keys: omittedDetailKeys,
          complete_error_in_parent: true as const,
        }),
  };
};

const matchingProcedureError = (
  lookupError: AnalysisErrorProjection,
  operation: string,
): z.output<typeof matchingProcedureErrorSchema> => {
  const providerId = nonEmptyDetailString(lookupError, "provider_id");
  return {
    projection: "matches-item-error-except-operation",
    code: lookupError.code,
    category: lookupError.category,
    operation,
    ...(providerId === undefined ? {} : { provider_id: providerId }),
    complete_error_in_parent: true,
  };
};

const compactResolvedProcedure = (
  procedure: Extract<BatchProcedureIdentity, { readonly status: "resolved" }>,
): z.output<typeof compactResolvedProcedureSchema> => ({
  status: "resolved",
  address: procedure.address,
  name: procedure.name,
  ...(procedure.name_error === undefined
    ? {}
    : { name_error: compactBatchError(procedure.name_error) }),
});

const compactStandaloneProcedure = (
  procedure: BatchProcedureIdentity,
): z.output<typeof standaloneCompactProcedureSchema> =>
  procedure.status === "resolved"
    ? compactResolvedProcedure(procedure)
    : { status: "unknown", error: compactBatchError(procedure.error) };

const compactErrorItemProcedure = (
  procedure: BatchProcedureIdentity,
  itemError: AnalysisErrorProjection,
): z.output<typeof errorItemCompactProcedureSchema> => {
  if (procedure.status === "resolved")
    return compactResolvedProcedure(procedure);
  const matchedOperation = matchingLookupOperation(procedure.error, itemError);
  return {
    status: "unknown",
    error:
      matchedOperation === undefined
        ? compactBatchError(procedure.error)
        : matchingProcedureError(procedure.error, matchedOperation),
  };
};

const batchUnknowns = (
  items: readonly BatchDecompileItem[],
  compactErrors: boolean,
): string[] => {
  const unknownIdentity = items.filter(
    ({ procedure }) => procedure.status === "unknown",
  ).length;
  return [
    ...(unknownIdentity === 0
      ? []
      : [
          `${String(unknownIdentity)} items have unknown procedure identity; their address is the caller's selector, not an observed entry.`,
        ]),
    "Evidence limitations aggregate every item's provider observations; each item row also carries its own observation's limitations. A batch covers only its selected procedures, and exhausting a page establishes nothing outside it.",
    ...(compactErrors
      ? [
          "Compact error projections omit verbose provider diagnostic detail keys and reference the item error only when every structured field of the retained procedure lookup error matched the item error except details.operation (and a matching details.refusal.operation). Matching fields reflect two independent provider calls, not one observation; complete error objects remain in parent Evidence and in items with error_detail complete.",
        ]
      : []),
  ];
};

const itemRow = (
  item: BatchDecompileItem,
  index: number,
  includePseudocode: boolean,
): z.output<typeof batchDecompileRowSchema> => {
  const identity = {
    index,
    address: item.address,
    procedure: item.procedure,
  };
  if (item.status === "ok")
    return {
      ...identity,
      status: "ok",
      pseudocode_code_units: item.pseudocode.length,
      ...(includePseudocode ? { pseudocode: item.pseudocode } : {}),
      ...(item.limitations === undefined
        ? {}
        : { limitations: item.limitations }),
    };
  if (item.status === "unavailable")
    return {
      ...identity,
      status: "unavailable",
      reason: item.reason,
      ...(item.pseudocode_absence === undefined
        ? {}
        : { pseudocode_absence: item.pseudocode_absence }),
      ...(item.limitations === undefined
        ? {}
        : { limitations: item.limitations }),
    };
  return {
    ...identity,
    status: "error",
    error: item.error,
    ...(item.limitations === undefined
      ? {}
      : { limitations: item.limitations }),
  };
};

const compactItemRow = (
  item: BatchDecompileItem,
  index: number,
  includePseudocode: boolean,
): z.output<typeof compactBatchDecompileRowSchema> => {
  const position = {
    index,
    address: item.address,
  };
  if (item.status === "ok")
    return {
      ...position,
      procedure: compactStandaloneProcedure(item.procedure),
      status: "ok",
      pseudocode_code_units: item.pseudocode.length,
      ...(includePseudocode ? { pseudocode: item.pseudocode } : {}),
      ...(item.limitations === undefined
        ? {}
        : { limitations: item.limitations }),
    };
  if (item.status === "unavailable")
    return {
      ...position,
      procedure: compactStandaloneProcedure(item.procedure),
      status: "unavailable",
      reason: item.reason,
      ...(item.pseudocode_absence === undefined
        ? {}
        : { pseudocode_absence: item.pseudocode_absence }),
      ...(item.limitations === undefined
        ? {}
        : { limitations: item.limitations }),
    };
  return {
    ...position,
    procedure: compactErrorItemProcedure(item.procedure, item.error),
    status: "error",
    error: compactBatchError(item.error),
    ...(item.limitations === undefined
      ? {}
      : { limitations: item.limitations }),
  };
};

const pseudocodeRefusal = (message: string) =>
  invalidAnalysisView(message, "index");

/** Select retained batch facts without repeating decompilation or changing its record. */
export const projectBatchDecompileView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView | BatchDecompileViewRequest>(
    admitted,
    "summary",
    "batch-decompile",
  );
  if (view === undefined)
    return invalidAnalysisView(
      "batch_decompile Evidence supports summary and batch-decompile views of items or pseudocode.",
    );
  const parsed = checkedBatch(parent);
  if (!parsed.ok) return parsed;
  const batch = parsed.value;
  const compactErrors =
    view.kind === "batch-decompile" && view.error_detail === "compact";
  const shared = {
    parent_evidence_id: parent.evidenceId,
    parent_operation: OPERATION,
    parent_digest: parent.evidenceId.slice(3),
    artifact: parent.artifact ?? null,
    limitations: boundedViewLimitations(parent),
    unknowns: boundedViewMessages(
      [],
      parent.evidenceId,
      "unknowns",
      batchUnknowns(batch.items, compactErrors),
    ),
  };
  const context = batchContext(parent, batch);
  if (view.kind === "summary")
    return ok({
      kind: "summary" as const,
      view,
      ...shared,
      summary: {
        ...context,
        ...summarizeBatch(batch.items),
        limitation_count: new Set(parent.limitations).size,
      },
      coverage: completeWithinViewCoverage(1),
    });
  if (view.collection === "items") {
    const indices = filterSet(view.where.indices);
    const addresses = filterSet(view.where.addresses);
    const entries = filterSet(view.where.procedure_addresses);
    const statuses = filterSet<string>(view.where.statuses);
    const matches = (item: (typeof batch.items)[number]) =>
      (addresses === undefined || addresses.has(item.address)) &&
      (statuses === undefined || statuses.has(item.status)) &&
      (entries === undefined ||
        (item.procedure.status === "resolved" &&
          entries.has(item.procedure.address)));
    const { error_detail, ...restView } = view;
    if (error_detail === "compact") {
      const compactView = { ...restView, error_detail: "compact" as const };
      const { rows, total } = selectViewRows(
        batch.items,
        view,
        matches,
        (item, index) => compactItemRow(item, index, view.include_pseudocode),
        indices,
      );
      return ok({
        kind: "batch-decompile" as const,
        view: compactView,
        ...shared,
        ...context,
        items: rows,
        coverage: pageViewCoverage(view.offset, rows.length, total),
      });
    }
    const completeView =
      error_detail === undefined
        ? restView
        : { ...restView, error_detail: "complete" as const };
    const { rows, total } = selectViewRows(
      batch.items,
      view,
      matches,
      (item, index) => itemRow(item, index, view.include_pseudocode),
      indices,
    );
    return ok({
      kind: "batch-decompile" as const,
      view: completeView,
      ...shared,
      ...context,
      items: rows,
      coverage: pageViewCoverage(view.offset, rows.length, total),
    });
  }
  const item = batch.items[view.index];
  if (item === undefined)
    return pseudocodeRefusal(
      `Item ${String(view.index)} is outside this batch of ${String(batch.items.length)}.`,
    );
  if (item.status !== "ok")
    return pseudocodeRefusal(
      `Item ${String(view.index)} has status ${item.status} and no pseudocode; read its reason or error and limitations through the items collection.`,
    );
  const page = analysisTextPage(item.pseudocode, view.offset, view.limit);
  if (!page.ok) return page;
  const { error_detail, ...restView } = view;
  if (error_detail === "compact")
    return ok({
      kind: "batch-decompile" as const,
      view: { ...restView, error_detail: "compact" as const },
      ...shared,
      ...context,
      item: {
        index: view.index,
        address: item.address,
        procedure: compactStandaloneProcedure(item.procedure),
        pseudocode_code_units: item.pseudocode.length,
        ...page.value.item,
      },
      coverage: page.value.coverage,
    });
  return ok({
    kind: "batch-decompile" as const,
    view:
      error_detail === undefined
        ? restView
        : { ...restView, error_detail: "complete" as const },
    ...shared,
    ...context,
    item: {
      index: view.index,
      address: item.address,
      procedure: item.procedure,
      pseudocode_code_units: item.pseudocode.length,
      ...page.value.item,
    },
    coverage: page.value.coverage,
  });
};

const deliveredProcedureSchema = z.looseObject({
  status: z.string(),
  name_error: z.unknown().optional(),
});

const deliveredPageSchema = z.looseObject({
  view: batchDecompileViewRequestSchema,
  items: z
    .array(
      z.looseObject({
        index: z.int(),
        status: z.string(),
        procedure: deliveredProcedureSchema.optional(),
      }),
    )
    .optional(),
  item: z
    .looseObject({
      procedure: deliveredProcedureSchema.optional(),
    })
    .optional(),
});

const procedureHasError = (
  procedure: z.output<typeof deliveredProcedureSchema> | undefined,
): boolean =>
  procedure?.status === "unknown" || procedure?.name_error !== undefined;

/**
 * The next selection when a delivered page did not fit: fewer rows, then one
 * body's text pages or compact error diagnostics, which need no export. Other
 * views are refused by kind first, because delivery asks about every view it
 * returns.
 */
export const smallerBatchDecompileSelection = (
  delivered: unknown,
): z.input<typeof batchDecompileViewRequestSchema> | undefined => {
  if (
    typeof delivered !== "object" ||
    delivered === null ||
    !("kind" in delivered) ||
    delivered.kind !== "batch-decompile"
  )
    return undefined;
  const page = deliveredPageSchema.safeParse(delivered);
  if (!page.success) return undefined;
  const { view, items = [], item } = page.data;
  if (view.collection === "pseudocode") {
    if (view.error_detail !== "compact" && procedureHasError(item?.procedure))
      return { ...view, error_detail: "compact" };
    return view.limit > 1
      ? { ...view, limit: Math.floor(view.limit / 2) }
      : undefined;
  }
  if (items.length > 1) return { ...view, limit: Math.floor(items.length / 2) };
  const [row] = items;
  if (row?.status === "ok" && view.include_pseudocode)
    return {
      kind: view.kind,
      collection: "pseudocode",
      index: row.index,
      ...(view.error_detail === "compact"
        ? { error_detail: "compact" as const }
        : {}),
    };
  if (
    row !== undefined &&
    view.error_detail !== "compact" &&
    (row.status === "error" || procedureHasError(row.procedure))
  )
    return { ...view, error_detail: "compact" };
  return undefined;
};
