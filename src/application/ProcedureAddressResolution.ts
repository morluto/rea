import type { AnalysisOperation } from "../ports/AnalysisProvider.js";
import {
  AnalysisInputError,
  AnalysisOutputError,
  type AnalysisInputErrorOptions,
} from "../domain/analysisErrorCore.js";
import type {
  AnalysisError,
  AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";

type AnalysisCall = (
  operation: AnalysisOperation,
  parameters: Readonly<Record<string, JsonValue>>,
  signal?: AbortSignal,
) => Promise<Result<JsonValue, AnalysisError>>;

/** Resolve a caller selector to an observed provider procedure identity. */
export const resolveProcedureAddress = async (
  call: AnalysisCall,
  procedure: string,
  signal?: AbortSignal,
): Promise<Result<string, AnalysisError>> => {
  const result = await call("procedure_address", { procedure }, signal);
  if (!result.ok) return result;
  return parseProcedureAddress(result.value);
};

const copySharedOptions = (
  error: AnalysisInputError,
  field: string,
): AnalysisErrorOptions => {
  const related =
    error.related === undefined
      ? undefined
      : {
          ...error.related,
          ...(error.related.parameters === undefined
            ? {}
            : {
                parameters: error.related.parameters.map((parameter) =>
                  parameter === "procedure" ? field : parameter,
                ),
              }),
        };
  return {
    ...(error.cause === undefined ? {} : { cause: error.cause }),
    ...(error.cleanupPrimary === undefined
      ? {}
      : { cleanupPrimary: error.cleanupPrimary }),
    ...(error.diagnostics === undefined
      ? {}
      : { diagnostics: error.diagnostics }),
    ...(error.limit === undefined ? {} : { limit: error.limit }),
    ...(related === undefined ? {} : { related }),
    ...(error.continuingCallerGuidance === undefined
      ? {}
      : { continuingCallerGuidance: error.continuingCallerGuidance }),
    ...(error.invocationDiagnostics === undefined
      ? {}
      : { invocationDiagnostics: error.invocationDiagnostics }),
    ...(error.capturedOutput === undefined
      ? {}
      : { capturedOutput: error.capturedOutput }),
    ...(error.cleanup === undefined ? {} : { cleanup: error.cleanup }),
    ...(error.partialObservation === undefined
      ? {}
      : { partialObservation: error.partialObservation }),
  };
};

const remapInputErrorOptions = (
  error: AnalysisInputError,
  field: string,
): AnalysisInputErrorOptions => {
  const sharedOptions = copySharedOptions(error, field);
  if (error.ambiguousSelector !== undefined) {
    const remappedField =
      error.ambiguousSelector.field[0] === "procedure"
        ? ([field, ...error.ambiguousSelector.field.slice(1)] as const)
        : error.ambiguousSelector.field;
    return {
      ...sharedOptions,
      ...(error.selectorRecovery === undefined
        ? {}
        : { selectorRecovery: error.selectorRecovery }),
      ...(error.conformsToInputContract
        ? { conformsToInputContract: true as const }
        : {}),
      ...(error.userMessage === undefined
        ? {}
        : { userMessage: error.userMessage }),
      ...(error.remediationAction === undefined
        ? {}
        : { remediationAction: error.remediationAction }),
      ambiguousSelector: {
        ...error.ambiguousSelector,
        field: remappedField,
      },
    };
  }
  if (
    error.conformsToInputContract &&
    error.userMessage !== undefined &&
    error.selectorRecovery !== undefined
  ) {
    return {
      ...sharedOptions,
      conformsToInputContract: true,
      userMessage: error.userMessage,
      selectorRecovery: error.selectorRecovery,
    };
  }
  if (
    error.conformsToInputContract &&
    error.userMessage !== undefined &&
    error.remediationAction !== undefined
  ) {
    return {
      ...sharedOptions,
      conformsToInputContract: true,
      userMessage: error.userMessage,
      remediationAction: error.remediationAction,
    };
  }
  return {
    ...sharedOptions,
    ...(error.selectorRecovery === undefined
      ? {}
      : { selectorRecovery: error.selectorRecovery }),
    conformsToInputContract: false,
    ...(error.userMessage === undefined
      ? {}
      : { userMessage: error.userMessage }),
    ...(error.remediationAction === undefined
      ? {}
      : { remediationAction: error.remediationAction }),
  };
};

/**
 * Reattribute an input refusal produced by delegated `procedure_address` lookup
 * to the caller-facing operation and selector field. Provider output errors,
 * cancellations, and unrelated failures stay unchanged so their owner stays visible.
 */
export const remapProcedureAddressError = (
  error: AnalysisError,
  operation: string,
  field: string,
): AnalysisError => {
  if (
    !(error instanceof AnalysisInputError) ||
    error.operation !== "procedure_address"
  ) {
    return error;
  }
  const remappedIssues = error.issues.map((issue) =>
    issue.path[0] === "procedure"
      ? { ...issue, path: [field, ...issue.path.slice(1)] }
      : issue,
  );
  return new AnalysisInputError(
    operation,
    remapInputErrorOptions(error, field),
    remappedIssues,
  );
};

/** Validate the provider-owned canonical identity without changing its source value. */
export const parseProcedureAddress = (
  value: JsonValue,
): Result<string, AnalysisError> =>
  typeof value === "string" && value.length > 0
    ? ok(value)
    : err(
        new AnalysisOutputError(
          "procedure_address",
          "provider returned no canonical procedure address",
        ),
      );
