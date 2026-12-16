import { z } from "zod";
import {
  primaryAnalysisError,
  type AnalysisError,
  type AnalysisErrorOptions,
  type AnalysisPartialObservation,
} from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisOutputError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import type { Evidence } from "../domain/evidence.js";
import {
  freezeJsonSnapshot,
  isImmutableJsonSnapshot,
} from "../domain/immutableJson.js";
import {
  jsonValueSchema,
  serializedJsonValueSchema,
  type JsonValue,
} from "../domain/jsonValue.js";
import { analysisOperationInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { err, ok, type Result } from "../domain/result.js";
import type {
  AnalysisExecution,
  ExecutionOptions,
} from "../ports/AnalysisProvider.js";
import { createAnalysisExecutionEvidence } from "../domain/analysisObservation.js";

export interface ProviderOperationRequest {
  readonly input: unknown;
}

export interface ProviderOperationPort<
  TRequest extends ProviderOperationRequest,
> {
  execute(
    request: TRequest,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>>;
}

export const executeProviderOperation = async <
  TRequest extends ProviderOperationRequest,
>(
  operation: string,
  input: unknown,
  options: ExecutionOptions | undefined,
  schema: z.ZodType<TRequest>,
  provider: ProviderOperationPort<TRequest>,
  confidence: "observed" | "derived",
  buildEvidence?: (request: TRequest, execution: AnalysisExecution) => Evidence,
): Promise<Result<Evidence, AnalysisError>> => {
  if (options?.signal?.aborted)
    return err(cancelledBy(operation, options.signal));
  const request = schema.safeParse({ operation, input });
  if (!request.success)
    return err(
      analysisOperationInputErrorFromIssues(
        operation,
        request.error.issues,
        input,
        request.error,
      ),
    );
  const executed = await provider.execute(request.data, options);
  if (!executed.ok) return executed;
  const evidence =
    buildEvidence !== undefined
      ? buildEvidence(request.data, executed.value)
      : createAnalysisExecutionEvidence(
          operation,
          request.data.input,
          executed.value,
          confidence,
        );
  return completeProviderEvidence(evidence, options?.signal);
};

export class ProviderOperationService<
  TOperation extends string,
  TRequest extends ProviderOperationRequest,
  TPort extends ProviderOperationPort<TRequest> =
    ProviderOperationPort<TRequest>,
> {
  constructor(
    readonly provider: TPort,
    private readonly schema: z.ZodType<TRequest>,
    private readonly confidence:
      | "observed"
      | "derived"
      | ((operation: TOperation) => "observed" | "derived") = "observed",
    private readonly buildEvidence?: (
      request: TRequest,
      execution: AnalysisExecution,
    ) => Evidence,
  ) {}

  close(): Promise<void> {
    return (
      (this.provider as { close?: () => Promise<void> }).close?.() ??
      Promise.resolve()
    );
  }

  execute(
    operation: TOperation,
    input: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const resolvedConfidence =
      typeof this.confidence === "function"
        ? this.confidence(operation)
        : this.confidence;
    return executeProviderOperation(
      operation,
      input,
      options,
      this.schema,
      this.provider,
      resolvedConfidence,
      this.buildEvidence,
    );
  }
}

export const parseProviderJsonReport = <Schema extends z.ZodType>(
  operation: string,
  result: unknown,
  schema: Schema,
  nonJsonMessage: string,
  malformedMessage: string,
): Result<
  { readonly source: JsonValue; readonly facts: z.output<Schema> },
  AnalysisOutputError
> => {
  const json = jsonValueSchema.safeParse(result);
  if (!json.success)
    return err(
      new AnalysisOutputError(operation, nonJsonMessage, { cause: json.error }),
    );

  const report = schema.safeParse(json.data);
  if (!report.success)
    return err(
      new AnalysisOutputError(operation, malformedMessage, {
        cause: report.error,
      }),
    );

  return ok({ source: json.data, facts: report.data });
};

export const completeProviderEvidence = (
  evidence: Evidence,
  signal?: AbortSignal,
  capturedOutput?: AnalysisErrorOptions["capturedOutput"],
): Result<Evidence, AnalysisCancelledError> => {
  if (signal?.aborted)
    return err(
      cancelledBy(evidence.operation, signal, {
        partialObservation: evidence,
        ...(capturedOutput === undefined ? {} : { capturedOutput }),
      }),
    );
  return ok(evidence);
};

export const artifactFailureObservation = (failure: AnalysisError) =>
  failure.partialObservation ??
  primaryAnalysisError(failure).partialObservation;

export const retainProjectedArtifactObservation = (
  failure: AnalysisError,
  source: AnalysisPartialObservation | undefined,
  evidence: AnalysisPartialObservation,
  includeEmptyOwners = true,
): void => {
  for (
    let owner: AnalysisError | undefined = failure;
    owner !== undefined;
    owner = owner.cleanupPrimary
  )
    if (
      owner.partialObservation === source ||
      (includeEmptyOwners && owner.partialObservation === undefined)
    )
      owner.partialObservation = evidence;
};

export const retainCompletedArtifactEvidence = (
  error: AnalysisError,
  evidence: AnalysisPartialObservation,
): void => {
  const source = error.partialObservation;
  if (source !== undefined)
    retainProjectedArtifactObservation(error, source, evidence, false);
};

export const keepIncompleteObservation = (
  error: AnalysisError,
  operation: string,
  reason: string,
): AnalysisError => {
  const seen = new Set<AnalysisError>();
  const judged = new Map<object, AnalysisPartialObservation | undefined>();
  let current: AnalysisError | undefined = error;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    const partial = current.partialObservation;
    if (
      partial !== undefined &&
      !isImmutableJsonSnapshot(partial) &&
      typeof partial === "object"
    ) {
      let snapshot = judged.get(partial);
      if (!judged.has(partial)) {
        const parsed = serializedJsonValueSchema.safeParse(partial);
        snapshot = parsed.success
          ? (freezeJsonSnapshot(parsed.data) as AnalysisPartialObservation)
          : undefined;
        judged.set(partial, snapshot);
      }
      if (snapshot === undefined) {
        current.partialObservation = undefined;
        current.retainSecondaryFailure(
          new AnalysisOutputError(operation, reason),
        );
      } else current.partialObservation = snapshot;
    }
    current = current.cleanupPrimary;
  }
  return error;
};
