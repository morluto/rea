import type { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import { setJsonProperty } from "../../kernel/setJsonProperty.js";
import type { AnalysisErrorProjection } from "../analysisErrorProjection.js";
import { equalJsonValues, type JsonValue } from "../jsonValue.js";
import { jsonValueByteLength } from "../jsonValueByteLength.js";
import type { BatchProcedureIdentity } from "../native/batchDecompile.js";
import type {
  BatchDecompileViewRequest,
  batchDecompileRowSchema,
  compactBatchDecompileRowSchema,
  compactBatchErrorSchema,
  matchingProcedureErrorSchema,
  compactResolvedProcedureSchema,
  standaloneCompactProcedureSchema,
  errorItemCompactProcedureSchema,
} from "./batchDecompileViewSchemas.js";

export const COMPACT_ERROR_NOTICE =
  "Matching errors represent two independent provider calls. Their fields agree except for the operation. Read the complete errors in the parent Evidence or request error_detail complete.";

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
  return equalJsonValues(normalizedLookup, normalizedDecompile)
    ? lookupOperation
    : undefined;
};

const compactBatchError = (
  error: AnalysisErrorProjection,
): z.output<typeof compactBatchErrorSchema> => {
  const retainedDetails: Record<string, JsonValue> = {};
  const omittedDetailKeys: string[] = [];
  const { details, ...fields } = error;
  if (details !== undefined) {
    for (const [key, value] of Object.entries(details)) {
      if (COMPACT_OMITTED_DETAIL_KEYS.has(key)) {
        omittedDetailKeys.push(key);
        continue;
      }
      setJsonProperty(retainedDetails, key, value);
    }
  }
  omittedDetailKeys.sort();
  return {
    projection: "compact",
    ...fields,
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

export const compactStandaloneProcedure = (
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

export const compactBatchRow = (
  row: z.output<typeof batchDecompileRowSchema>,
): z.output<typeof compactBatchDecompileRowSchema> => {
  return row.status === "error"
    ? {
        ...row,
        procedure: compactErrorItemProcedure(row.procedure, row.error),
        error: compactBatchError(row.error),
      }
    : { ...row, procedure: compactStandaloneProcedure(row.procedure) };
};

const detailFieldBytes = (mode: BatchDecompileViewRequest["error_detail"]) =>
  mode === undefined ? 0 : jsonValueByteLength({ error_detail: mode }) - 1;

const compactOverhead =
  jsonValueByteLength(COMPACT_ERROR_NOTICE) + 1 + detailFieldBytes("compact");

export const shorterCompactSelection = (
  view: BatchDecompileViewRequest,
  original: JsonValue,
  projected: JsonValue,
) => {
  const before =
    jsonValueByteLength(original) + detailFieldBytes(view.error_detail);
  const after = jsonValueByteLength(projected, before) + compactOverhead;
  return after < before
    ? { ...view, error_detail: "compact" as const }
    : undefined;
};
