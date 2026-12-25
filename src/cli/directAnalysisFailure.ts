import {
  AnalysisError,
  sourcePublicationRecoveryOf,
} from "../domain/analysisErrorBase.js";
import {
  analysisErrorRetry,
  projectAnalysisError,
  type AnalysisErrorProjection,
} from "../domain/analysisErrorProjection.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type {
  DirectAnalysisContext,
  DirectAnalysisResult,
} from "../application/DirectAnalysisCleanup.js";
import {
  CliOutcome,
  cliAnalysisFailure,
  cliFailureFromDocument,
  cliNestedAnalysisFailure,
} from "../cliLogging.js";
import { withEvidenceCallerInputPath } from "../domain/evidence.js";
import { recognizeEvidence } from "../domain/evidenceValidation.js";
import { isRecord } from "../kernel/isRecord.js";

const projectInvocationFailure = (
  error: AnalysisError,
  callerInputPath?: string,
): AnalysisErrorProjection => {
  const projection = projectAnalysisError(error, "invocation");
  if (callerInputPath === undefined) return projection;
  const partial = projection.details?.partial_observation;
  const wrapped = isRecord(partial) && partial.kind === "unretained-evidence";
  const observation = recognizeEvidence(wrapped ? partial.evidence : partial);
  const rebound =
    !observation.ok || observation.value === undefined
      ? undefined
      : withEvidenceCallerInputPath(observation.value, callerInputPath);
  const completed = sourcePublicationRecoveryOf(error)?.completed;
  const completedWithPath =
    completed?.kind === "unretained-evidence" ||
    completed?.kind === "inline-evidence"
      ? {
          ...completed,
          evidence: withEvidenceCallerInputPath(
            completed.evidence,
            callerInputPath,
          ),
        }
      : completed?.kind === "unretained-observation"
        ? {
            ...completed,
            observation: {
              ...completed.observation,
              caller_input_path: callerInputPath,
            },
          }
        : undefined;
  if (rebound === undefined && completedWithPath === undefined)
    return projection;
  return {
    ...projection,
    details: {
      ...projection.details,
      ...(rebound === undefined
        ? {}
        : {
            partial_observation: wrapped
              ? { ...partial, evidence: rebound }
              : rebound,
          }),
      ...(completedWithPath === undefined
        ? {}
        : { completed_observation: completedWithPath }),
    },
  };
};

const cleanupIncompleteRetry = (failure: AnalysisError) => {
  const retry = analysisErrorRetry(failure);
  return retry === "same_call" ? "change_first" : retry;
};

const directFailureProjection = (
  { callerInputPath, cleanup: failed }: DirectAnalysisContext,
  error: AnalysisError,
): AnalysisErrorProjection => {
  const project = (failure: AnalysisError) =>
    projectInvocationFailure(failure, callerInputPath);
  if (failed === undefined) return project(error);
  const { result } = failed;
  if (!error.cleanupIncomplete) {
    if (!result.ok) return project(error);
    const history = error.diagnosticsFor("invocation");
    return {
      ...project(error),
      message: "Analysis completed before the first cleanup attempt failed.",
      remediation: {
        action: "Cleanup has since completed. Use the returned observation.",
      },
      details: {
        cleanup: "complete",
        ...(history === undefined ? {} : { cleanup_history: history }),
        partial_observation: result.value,
      },
    };
  }
  if (
    !result.ok &&
    failed.error.carriesCleanup &&
    !failed.error.cleanupIncomplete
  ) {
    const primary = project(result.error);
    const history = error.diagnosticsFor("invocation");
    return history === undefined
      ? primary
      : {
          ...primary,
          details: { ...primary.details, cleanup_history: history },
        };
  }
  const cleanup = project(failed.error);
  if (!result.ok) {
    const primary = project(result.error);
    return {
      ...primary,
      code: "cleanup_incomplete",
      retryable: false,
      retry_class: cleanupIncompleteRetry(error),
      remediation: cleanup.remediation,
      details: {
        ...primary.details,
        resources: [...error.cleanupResources],
        cleanup: "incomplete",
        execution_failure: primary.details?.execution_failure ?? primary.code,
        cleanup_error: cleanup,
      },
    };
  }
  return {
    ...cleanup,
    code: "cleanup_incomplete",
    retryable: false,
    retry_class: cleanupIncompleteRetry(error),
    details: {
      ...cleanup.details,
      cleanup: "incomplete",
      partial_observation: result.value,
    },
  };
};

export const directFailureOutcome = (
  result: DirectAnalysisContext & { readonly error: AnalysisError | JsonValue },
): CliOutcome<JsonValue> =>
  result.error instanceof AnalysisError
    ? cliAnalysisFailure(
        directFailureProjection(result, result.error),
        "Analysis failed",
      )
    : cliFailureFromDocument(result.error);

export const directAnalysisOutcome = (
  result: DirectAnalysisResult<unknown>,
): CliOutcome =>
  result.ok ? new CliOutcome(result.value) : directFailureOutcome(result);

export const sessionStatusOutcome = (
  result: DirectAnalysisResult<JsonValue>,
): CliOutcome =>
  result.ok || result.cleanup !== undefined
    ? directAnalysisOutcome(result)
    : cliNestedAnalysisFailure(projectInvocationFailure(result.error));
