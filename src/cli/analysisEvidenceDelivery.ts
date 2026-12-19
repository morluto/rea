import { isAborted } from "../domain/analysisErrorCore.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
} from "../domain/analysisErrorCore.js";
import { ANALYSIS_VIEW_PROVIDER } from "../domain/investigationProviders.js";
import {
  explicitValuesOccurIn,
  redactExplicitText,
} from "../domain/explicitSensitiveValues.js";
import {
  clearCliEvidencePublication,
  cliPublicationInvocation,
  recordCliEvidencePublication,
  type PublishedEvidenceReceipt,
} from "./cliEvidencePublication.js";
import { recordCliDeliveredEvidence } from "./cliResultControls.js";
import type { AnalysisViewRequest } from "../domain/analysisView/analysisViewRequest.js";
import {
  isImmutableEvidence,
  indexEvidenceById,
  parseEvidence,
  withEvidenceCallerInputPath,
  type Evidence,
  type CallerInputPaths,
} from "../domain/evidence.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { EvidenceBundle } from "../domain/evidenceBundle.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { redactExplicitFailure } from "../domain/explicitSensitiveFailure.js";
import { err, ok, type Result } from "../domain/result.js";
import { EvidenceFileError } from "../domain/evidenceErrors.js";
import type { RetentionStop } from "./cliEvidenceRetention.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import {
  cliEvidenceDeliveryInputError,
  type CliDeliveryDetail,
} from "./analysisEvidenceDeliveryOptions.js";
import {
  agentBudgetDelivery,
  selectedSummaryOverflow,
  budgetedSummaryBytes,
  currentAgentResultBudget,
  failureEnvelopeBytes,
  PARTIAL_OBSERVATION_DELIVERY,
  type AgentBudgetDelivery,
  type AgentBudgetRecovery,
} from "../domain/agentResultBudget.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import {
  boundedFailureSummary,
  failureEvidence,
} from "../domain/agentBudgetFailure.js";
import { readCliErrorDocument } from "../contracts/errorSchemas.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import { isRecord } from "../kernel/isRecord.js";
import { projectCliAnalysisResult } from "./projectCliAnalysisResult.js";
import { bindCliEvidenceCallerPath } from "./cliEvidenceCallerPath.js";
import type { AnalysisResultWithSources } from "../application/investigation/recordEvidenceSources.js";

interface CliEvidencePublication {
  readonly view?: AnalysisViewRequest;
  readonly operation: string;
  readonly signal: AbortSignal;
  readonly detail: CliDeliveryDetail;
  /** Operation-selected default; the caller's explicit detail remains unchanged. */
  readonly defaultSummary?: boolean;
  readonly evidenceOutput: string | undefined;
  readonly callerInputPath?: string;
  readonly callerInputPaths?: CallerInputPaths;
  readonly sourceEvidence?: readonly Evidence[];
  readonly sensitiveValues?: readonly string[];
  readonly rerunRecoversResult?: boolean;
}

interface CliEvidenceDelivery extends CliEvidencePublication {
  readonly providerId: string;
}

export const deliverCliAnalysisEvidence = async (
  input: CliEvidenceDelivery & {
    readonly run: () => Promise<Result<Evidence, AnalysisError>>;
    readonly service: { close(): Promise<void> };
  },
) => {
  const {
    run,
    service,
    providerId,
    operation,
    signal,
    detail,
    evidenceOutput,
  } = input;
  const redactFailure = (error: AnalysisError) =>
    redactExplicitFailure(error, input.sensitiveValues ?? []);
  const inputError = cliEvidenceDeliveryInputError(input);
  if (inputError !== undefined)
    return finishAnalysisCommand(
      async () => ({ ok: false, error: inputError }),
      service,
      providerId,
      operation,
      signal,
      undefined,
      { redactFailure },
    ).then(projectCliAnalysisResult);
  const callerInputPath =
    input.callerInputPath === undefined ||
    revealsSensitiveValue(input.callerInputPath, input)
      ? undefined
      : input.callerInputPath;
  const callerInputPaths = safeCallerInputPaths(input);
  const complete = await finishAnalysisCommand(
    callerInputPath === undefined && callerInputPaths === undefined
      ? run
      : bindCliEvidenceCallerPath(callerInputPath, run, callerInputPaths),
    service,
    providerId,
    operation,
    signal,
    undefined,
    { redactFailure },
  );
  return publishCliAnalysisEvidence(complete, {
    operation,
    signal,
    detail,
    evidenceOutput,
    ...(input.callerInputPath === undefined
      ? {}
      : { callerInputPath: input.callerInputPath }),
    ...(input.sensitiveValues === undefined
      ? {}
      : { sensitiveValues: input.sensitiveValues }),
    ...(input.view === undefined ? {} : { view: input.view }),
    ...(input.sourceEvidence === undefined
      ? {}
      : { sourceEvidence: input.sourceEvidence }),
  });
};

const withUndeliveredSourceClosure = async (
  failure: JsonValue,
  input: CliEvidencePublication,
): Promise<JsonValue> => {
  if (input.evidenceOutput === undefined || !isRecord(failure)) return failure;
  const { details } = failure;
  if (!isRecord(details) || details.partial_observation === undefined)
    return failure;
  const { undeliveredSourceClosure } =
    await import("../application/AnalysisEvidenceSources.js");
  const closure = undeliveredSourceClosure(
    details.partial_observation,
    input.sourceEvidence ?? [],
    { inlineRecords: (input.sensitiveValues?.length ?? 0) === 0 },
  );
  return closure === undefined
    ? failure
    : { ...failure, details: { ...details, source_closure: closure } };
};

export const publishCliAnalysisEvidence = async (
  result: AnalysisResultWithSources<Evidence, JsonValue>,
  input: CliEvidencePublication,
): Promise<JsonValue> => {
  const { detail, evidenceOutput } = input;
  const capturedSources = [
    ...(input.sourceEvidence ?? []),
    ...(result.sourceEvidence ?? []),
  ];
  const closureInput =
    capturedSources.length === 0
      ? input
      : { ...input, sourceEvidence: capturedSources };
  const projectFailure = (error: AnalysisError) =>
    projectAnalysisError(
      redactExplicitFailure(error, input.sensitiveValues ?? []),
    );
  if (!result.ok)
    return evidenceOutput === undefined
      ? retainOverBudgetFailure(
          await budgetFailurePartialEvidence(result.error, closureInput),
          closureInput,
          result.error,
        )
      : publishFailurePartialEvidence(
          result.error,
          evidenceOutput,
          closureInput,
        );
  const complete = parseEvidence(result.value);
  recordCliDeliveredEvidence(complete);
  const inputError = cliEvidenceDeliveryInputError(input);
  if (inputError !== undefined) {
    inputError.retainPartialObservation(complete);
    return projectFailure(inputError);
  }
  const defaultSummary = input.defaultSummary === true && detail === undefined;
  const selectedInput = defaultSummary
    ? { ...closureInput, detail: "summary" as const }
    : closureInput;
  if (defaultSummary && evidenceOutput === undefined)
    return deliverDefaultSummary(complete, selectedInput, projectFailure);
  const overBudget = defaultSummary
    ? undefined
    : budgetDelivery(complete, input);
  if (evidenceOutput === undefined)
    return overBudget === undefined
      ? complete
      : deliverRetainedSummary(
          complete,
          closureInput,
          overBudget,
          projectFailure,
        );
  const outputPath = absoluteCallerPath(evidenceOutput);
  const published = await publishDeliveredEvidence(
    complete,
    evidenceOutput,
    selectedInput,
    overBudget !== undefined,
  );
  if (!published.ok) {
    const failure = projectFailure(published.error.error);
    if (published.error.viewRefused === true)
      return publishRefusedViewParent(
        failure,
        complete,
        evidenceOutput,
        closureInput,
      );
    return published.error.committed
      ? failure
      : withUndeliveredSourceClosure(failure, closureInput);
  }
  if (!published.value.summarized) return published.value.delivered;
  const answer = {
    summary: published.value.delivered,
    evidence_bundle: published.value.receipt,
  };
  if (defaultSummary)
    return defaultSummaryAnswer(complete, answer, input, {
      kind: "evidence-file",
      path: revealsSensitiveValue(outputPath, input) ? undefined : outputPath,
    });
  return published.value.budgeted && overBudget !== undefined
    ? budgetedSummaryAnswer(answer, (withheld) =>
        overBudget(
          {
            kind: "evidence-file",
            path: revealsSensitiveValue(outputPath, input)
              ? undefined
              : outputPath,
          },
          withheld,
        ),
      )
    : answer;
};

/** One recovery contract for default summaries that cannot retain their parent. */
export const defaultSummaryRetentionError = (
  operation: string,
  reason = "The retained-Evidence cache is disabled.",
): AnalysisError =>
  new AnalysisCapabilityUnavailableError(
    ANALYSIS_VIEW_PROVIDER.id,
    operation,
    reason,
    {
      userMessage:
        "The summary needs retained Evidence. Select --detail complete, enable retention, or provide --evidence_output.",
    },
  );

/** Keep a fitting default summary normal; withhold only a measured oversized response. */
const defaultSummaryAnswer = (
  complete: Evidence,
  answer: {
    readonly summary: Evidence;
    readonly evidence_bundle: JsonValue;
    readonly retention_failure?: string;
  },
  input: CliEvidencePublication,
  recovery: AgentBudgetRecovery,
): JsonValue => {
  const overflow = selectedSummaryOverflow(
    answer as unknown as JsonValue,
    cliPublicationInvocation().agentBudgetSeed,
  );
  if (overflow === undefined) return answer as unknown as JsonValue;
  const { summary: _withheld, ...receipt } = answer;
  return {
    ...receipt,
    delivery: agentBudgetDelivery({
      operation: input.operation,
      evidenceId: complete.evidence_id,
      completeBytes: jsonValueByteLength(complete),
      budget: overflow.budget,
      recovery,
      withheld: true,
      withheldSummaryBytes: overflow.bytesAtLeast,
    }),
  } as unknown as JsonValue;
};

/** Retain an operation's normal summary without claiming its result exceeded a budget. */
const deliverDefaultSummary = async (
  complete: Evidence,
  input: CliEvidencePublication,
  projectFailure: (error: AnalysisError) => JsonValue,
): Promise<JsonValue> => {
  const prepared = await prepareDeliveredEvidence(complete, input);
  if (!prepared.ok) return projectFailure(prepared.error.error);
  const retained = await retainSummaryEvidence(
    complete,
    input,
    jsonValueByteLength(complete),
    prepared.value.delivered,
  );
  if (retained?.ok === true)
    return defaultSummaryAnswer(
      complete,
      {
        summary: prepared.value.delivered,
        evidence_bundle: retained.value.receipt,
        ...(retained.value.retentionFailure === undefined
          ? {}
          : { retention_failure: retained.value.retentionFailure }),
      },
      input,
      {
        kind: "cache-file",
        path: retained.value.path,
        ...(retained.value.retentionFailure === undefined
          ? {}
          : { reason: retained.value.retentionFailure }),
      },
    );
  if (retained?.ok === false && retained.error.reportError !== undefined)
    return projectFailure(retained.error.reportError);
  const reason =
    retained?.error.reason ?? "The retained-Evidence cache is disabled.";
  const failure = projectFailure(
    defaultSummaryRetentionError(
      input.operation,
      reason,
    ).retainPartialObservation(complete),
  );
  // A late cache failure may follow an expensive completed observation. Apply
  // the existing partial-result budget without retrying the failed cache write.
  return budgetFailurePartialEvidence(
    failure,
    { ...input, detail: undefined },
    { reason },
  );
};

/**
 * An over-budget result without --evidence_output: its summary, with the
 * complete Evidence kept in the private cache when that is on, and the
 * rerun arguments otherwise. An operation without a summary view keeps
 * complete delivery, as does one whose rerun would not reproduce it when
 * the cache does not keep it.
 */
const deliverRetainedSummary = async (
  complete: Evidence,
  input: CliEvidencePublication,
  overBudget: OverBudgetDelivery,
  projectFailure: (error: AnalysisError) => JsonValue,
): Promise<JsonValue> => {
  const summary = await overBudgetSummary(complete);
  if (summary === undefined) return complete;
  const retained = await retainSummaryEvidence(
    complete,
    input,
    overBudget({ kind: "not-retained" }).complete_bytes,
    summary,
  );
  if (retained?.ok === false && retained.error.reportError !== undefined)
    return projectFailure(retained.error.reportError);
  if (retained?.ok !== true && input.rerunRecoversResult === false)
    return complete;
  return retained?.ok === true
    ? budgetedSummaryAnswer(
        { summary, evidence_bundle: retained.value.receipt },
        (withheld) => cacheFileDelivery(overBudget, retained.value, withheld),
      )
    : budgetedSummaryAnswer({ summary }, (withheld) =>
        notRetainedDelivery(
          overBudget,
          retained?.error.reason,
          input,
          withheld,
        ),
      );
};

const budgetedSummaryAnswer = (
  answer: { readonly summary: Evidence; readonly evidence_bundle?: unknown },
  delivery: (withheld: boolean) => AgentBudgetDelivery,
): JsonValue => {
  const delivered = delivery(false);
  const complete = { ...answer, delivery: delivered } as unknown as JsonValue;
  if (
    jsonValueByteLength(complete, delivered.budget_bytes + 1) <=
    delivered.budget_bytes
  )
    return complete;
  const { summary: _withheld, ...rest } = answer;
  return { ...rest, delivery: delivery(true) } as unknown as JsonValue;
};

const cacheFileDelivery = (
  overBudget: OverBudgetDelivery,
  retained: {
    readonly path: string | undefined;
    readonly retentionFailure?: string;
  },
  withheld = false,
): AgentBudgetDelivery =>
  overBudget(
    {
      kind: "cache-file",
      path: retained.path,
      ...(retained.retentionFailure === undefined
        ? {}
        : { reason: retained.retentionFailure }),
    },
    withheld,
  );

const notRetainedDelivery = (
  overBudget: OverBudgetDelivery,
  reason: string | undefined,
  input: Pick<CliEvidencePublication, "sensitiveValues">,
  withheld = false,
): AgentBudgetDelivery =>
  overBudget(
    {
      kind: "not-retained",
      ...(reason === undefined
        ? {}
        : {
            reason: redactExplicitText(reason, input.sensitiveValues ?? []),
          }),
    },
    withheld,
  );

/**
 * Keep a summarized result this invocation was not told to save in the
 * private retained-Evidence cache, so it pages without a rerun. Undefined
 * when retention is off (--no-retain, or the setting is 0); a failure says
 * why, and the result falls back to the rerun arguments unless the writer
 * committed or left incomplete staging cleanup.
 */
const retainSummaryEvidence = async (
  complete: Evidence,
  input: CliEvidencePublication,
  completeBytes: number,
  summary?: Evidence,
): Promise<
  | Result<
      {
        readonly path: string | undefined;
        readonly receipt: JsonValue;
        readonly retentionFailure?: string;
      },
      {
        readonly reason: string;
        readonly reportError?: AnalysisError;
        readonly committed?: boolean;
        readonly committedPath?: string;
        readonly recordSha256?: string;
      }
    >
  | undefined
> => {
  const { retention } = cliPublicationInvocation();
  if (retention === undefined) return undefined;
  const sensitiveCachePathReason =
    "The retained-Evidence cache path contains a value marked sensitive, so nothing was retained.";
  if (revealsSensitiveValue(retention.directory, input))
    return err({ reason: sensitiveCachePathReason });
  const {
    retainCliEvidence,
    retainedEvidenceCapacityRefusal,
    retainedEvidenceDigest,
    retainedEvidenceBundleDigest,
  } = await import("./cliEvidenceRetention.js");
  let prepared: PreparedCliEvidence;
  let recordSha256: string;
  let cacheKey: string;
  try {
    const projected = await prepareDeliveredEvidence(
      complete,
      input,
      summary ?? (await overBudgetSummary(complete)),
    );
    if (!projected.ok) {
      return err({
        reason: redactExplicitText(
          projected.error.error.message,
          input.sensitiveValues ?? [],
        ),
      });
    }
    prepared = projected.value;
    const capacityRefusal = retainedEvidenceCapacityRefusal(
      completeBytes,
      retention.capBytes,
    );
    if (capacityRefusal !== undefined) {
      return err({
        reason: redactExplicitText(
          capacityRefusal.reason,
          input.sensitiveValues ?? [],
        ),
      });
    }
    recordSha256 = retainedEvidenceDigest(complete);
    cacheKey = retainedEvidenceBundleDigest(prepared.bundle);
  } catch (cause: unknown) {
    return err({
      reason: redactExplicitText(
        "The retained-Evidence cache could not be used: " + errorMessage(cause),
        input.sensitiveValues ?? [],
      ),
    });
  }
  let attemptedPath: string | undefined;
  let publishedReceipt: PublishedEvidenceReceipt | undefined;
  const kept = await retainCliEvidence<AnalysisError>({
    cacheKey,
    completeBytes,
    retention,
    inputPath: input.callerInputPath,
    rejectResolvedDirectory: (resolved) =>
      revealsSensitiveValue(resolved, input)
        ? sensitiveCachePathReason
        : undefined,
    write: async (path) => {
      attemptedPath = path;
      const published = await publishPreparedEvidence(prepared, path, input);
      if (published.ok) {
        publishedReceipt = published.value.receipt;
        const { bytes } = published.value.receipt;
        return ok({ bytes });
      }
      const { error, committed } = published.error;
      if (
        error instanceof EvidenceFileError &&
        error.reason === "exists" &&
        !error.cleanupIncomplete
      )
        return err("exists");
      return err({
        reason: redactExplicitText(error.message, input.sensitiveValues ?? []),
        ...(committed
          ? { committed: error }
          : error.cleanupIncomplete
            ? { cleanupIncomplete: error }
            : error instanceof AnalysisCancelledError
              ? { cancelled: error }
              : {}),
      });
    },
  });
  const cacheReceipt = (path: string, bytes: number) => ({
    ...bundleReceipt(path, bytes, input),
    record_sha256: recordSha256,
  });
  if (!kept.ok) {
    const redactedReason = redactExplicitText(
      kept.error.reason,
      input.sensitiveValues ?? [],
    );
    if (
      kept.error.fileRemains === true &&
      kept.error.remainingFile !== undefined
    ) {
      const receipt = cacheReceipt(
        kept.error.remainingFile.path,
        kept.error.remainingFile.bytes,
      );
      recordCliEvidencePublication(receipt);
      return ok({
        path: receipt.path,
        receipt,
        retentionFailure: redactedReason,
      });
    }
    if (
      kept.error.committed === undefined &&
      kept.error.fileRemains !== true &&
      publishedReceipt !== undefined
    )
      clearCliEvidencePublication(publishedReceipt);
    if (kept.error.committed !== undefined)
      return err({
        reason: redactedReason,
        reportError: kept.error.committed,
        committed: true,
        ...(attemptedPath === undefined
          ? {}
          : { committedPath: attemptedPath }),
        recordSha256,
      });
    if (kept.error.cleanupIncomplete !== undefined)
      return err({
        reason: redactedReason,
        reportError: kept.error.cleanupIncomplete,
        committed: false,
      });
    if (kept.error.cancelled !== undefined)
      return err({
        reason: redactedReason,
        reportError: kept.error.cancelled,
        committed: false,
      });
    return err({ reason: redactedReason });
  }
  const receipt = cacheReceipt(kept.value.path, kept.value.bytes);
  recordCliEvidencePublication(receipt);
  return ok({ path: receipt.path, receipt });
};

type OverBudgetDelivery = (
  recovery: AgentBudgetRecovery,
  withheld?: boolean,
) => AgentBudgetDelivery;

const deliveryJson = (delivery: AgentBudgetDelivery): JsonValue =>
  delivery as unknown as JsonValue;

const budgetDelivery = (
  complete: Evidence,
  input: CliEvidencePublication,
  envelopeBytes?: number,
): OverBudgetDelivery | undefined => {
  const invocation = cliPublicationInvocation();
  if (invocation.hasFilterOutput === true) return undefined;
  const budget = currentAgentResultBudget(invocation.agentBudgetSeed);
  const completeBytes = budgetedSummaryBytes({
    detail: input.detail,
    evidence: complete,
    budget,
    retained: true,
    pageable: true,
    ...(envelopeBytes === undefined ? {} : { envelopeBytes }),
  });
  return completeBytes === undefined || budget === undefined
    ? undefined
    : (recovery, withheld = false) =>
        agentBudgetDelivery({
          operation: complete.operation,
          evidenceId: complete.evidence_id,
          completeBytes,
          budget,
          recovery,
          ...(withheld ? { withheld: true as const } : {}),
        });
};

const failurePartialEvidence = (
  failure: JsonValue,
): { readonly failure: JsonObject; readonly partial: Evidence } | undefined => {
  if (
    !isRecord(failure) ||
    !isRecord(failure.details) ||
    failure.details.partial_observation === undefined
  )
    return undefined;
  try {
    return {
      failure,
      partial: parseEvidence(failure.details.partial_observation),
    };
  } catch {
    return undefined;
  }
};

const budgetFailurePartialEvidence = async (
  failure: JsonValue,
  input: CliEvidencePublication,
  failedRetention?: {
    readonly reason: string;
    readonly reportError?: AnalysisError;
    readonly committed?: boolean;
    readonly committedPath?: string;
    readonly recordSha256?: string;
  },
): Promise<JsonValue> => {
  const found = failurePartialEvidence(failure);
  if (found === undefined) return failure;
  if (found.partial.operation === input.operation)
    recordCliDeliveredEvidence(found.partial);
  const overBudget = budgetDelivery(
    found.partial,
    input,
    failureEnvelopeBytes(found.failure),
  );
  if (overBudget === undefined) return failure;
  const summary = await overBudgetSummary(found.partial);
  if (summary === undefined) return failure;
  const details = found.failure.details as JsonObject;
  const retained =
    failedRetention !== undefined
      ? err(failedRetention)
      : isAborted(input.signal) || found.failure.code === "cancelled"
        ? undefined
        : await retainSummaryEvidence(
            found.partial,
            input,
            overBudget({ kind: "not-retained" }).complete_bytes,
            summary,
          );
  // Either the cache file committed before a later failure, or staging
  // cleanup stayed incomplete before commit: preserve the original analysis
  // failure and report the committed receipt or remaining cleanup owner.
  if (retained?.ok === false && retained.error.reportError !== undefined) {
    const committedPath =
      retained.error.committed === true &&
      retained.error.committedPath !== undefined &&
      !revealsSensitiveValue(retained.error.committedPath, input)
        ? retained.error.committedPath
        : undefined;
    return refusedPartialPublication(
      found.failure,
      details,
      { error: retained.error.reportError, delivered: summary },
      input,
      retained.error.committed === true
        ? deliveryJson(overBudget({ kind: "cache-file", path: committedPath }))
        : undefined,
      { target: "retained-cache", recordSha256: retained.error.recordSha256 },
    );
  }
  if (retained?.ok === true) {
    const diagnostics = isRecord(details.diagnostics)
      ? details.diagnostics
      : {};
    return {
      ...found.failure,
      details: {
        ...details,
        partial_observation: summary,
        [PARTIAL_OBSERVATION_DELIVERY]: deliveryJson(
          cacheFileDelivery(overBudget, retained.value),
        ),
        diagnostics: {
          ...diagnostics,
          evidence_bundle: retained.value.receipt,
        },
      },
    };
  }
  return {
    ...found.failure,
    details: {
      ...details,
      partial_observation: summary,
      [PARTIAL_OBSERVATION_DELIVERY]: deliveryJson(
        notRetainedDelivery(overBudget, retained?.error.reason, input),
      ),
    },
  };
};

const retainOverBudgetFailure = async (
  failure: JsonValue,
  input: CliEvidencePublication,
  complete: JsonValue,
): Promise<JsonValue> => {
  const invocation = cliPublicationInvocation();
  if (
    invocation.retention === undefined ||
    invocation.hasFilterOutput === true ||
    input.detail === "complete" ||
    isAborted(input.signal)
  )
    return failure;
  const document = readCliErrorDocument(failure);
  if (document === undefined || document.projection.code === "cancelled")
    return failure;
  const { projection, envelope } = document;
  const enveloped = (delivered: JsonValue): JsonValue =>
    envelope === undefined || !isRecord(delivered)
      ? delivered
      : { ...envelope, ...delivered };
  const budget = currentAgentResultBudget(invocation.agentBudgetSeed);
  if (
    budget === undefined ||
    jsonValueByteLength(failure, budget.bytes + 1) <= budget.bytes
  )
    return failure;
  const completePartial =
    isRecord(complete) && isRecord(complete.details)
      ? complete.details.partial_observation
      : undefined;
  const retainedFailure: JsonValue =
    completePartial === undefined ||
    !isRecord(failure) ||
    !isRecord(failure.details)
      ? failure
      : {
          ...failure,
          details: { ...failure.details, partial_observation: completePartial },
        };
  const evidence = failureEvidence("cli", input.operation, retainedFailure);
  const retained = await retainSummaryEvidence(
    evidence,
    input,
    jsonValueByteLength(evidence),
  );
  if (retained?.ok === false && retained.error.reportError !== undefined)
    return enveloped(
      refusedPartialPublication(
        projection as unknown as JsonObject,
        (projection.details ?? {}) as JsonObject,
        { error: retained.error.reportError },
        input,
        undefined,
        { target: "retained-cache", recordSha256: retained.error.recordSha256 },
      ),
    );
  if (retained?.ok !== true || retained.value.path === undefined)
    return failure;
  const envelopeBytes =
    envelope === undefined
      ? 0
      : jsonValueByteLength(envelope as unknown as JsonValue) - 1;
  const summary = boundedFailureSummary(
    projection,
    budget.bytes - envelopeBytes,
    agentBudgetDelivery({
      operation: evidence.operation,
      evidenceId: evidence.evidence_id,
      completeBytes: jsonValueByteLength(retainedFailure),
      budget,
      recovery: {
        kind: "cache-file",
        path: retained.value.path,
        ...(retained.value.retentionFailure === undefined
          ? {}
          : { reason: retained.value.retentionFailure }),
      },
      failure: { tool: input.operation },
    }),
  );
  return enveloped(summary as unknown as JsonValue);
};

const overBudgetSummary = async (
  complete: Evidence,
): Promise<Evidence | undefined> => {
  const { summarizeOverBudgetEvidence } =
    await import("../application/analysisView/AnalysisViewService.js");
  const summary = summarizeOverBudgetEvidence(complete);
  if (!summary.ok) return undefined;
  return complete.caller_input_path !== undefined ||
    complete.caller_input_paths !== undefined
    ? withEvidenceCallerInputPath(
        summary.value,
        complete.caller_input_path,
        complete.caller_input_paths,
      )
    : summary.value;
};

interface PreparedCliEvidence {
  readonly complete: Evidence;
  readonly delivered: Evidence;
  readonly bundle: EvidenceBundle;
  readonly summarized: boolean;
  readonly budgeted: boolean;
}

interface CliEvidencePublicationFailure {
  readonly error: AnalysisError;
  readonly committed: boolean;
  readonly delivered?: Evidence;
  readonly viewRefused?: true;
}

const prepareDeliveredEvidence = async (
  complete: Evidence,
  input: CliEvidencePublication,
  budgeted?: Evidence,
): Promise<Result<PreparedCliEvidence, CliEvidencePublicationFailure>> => {
  const summarized = input.detail === "summary" || budgeted !== undefined;
  const delivered =
    input.detail === "summary"
      ? (
          await import("../application/analysisView/AnalysisViewService.js")
        ).inspectAnalysisViewValidated(
          {
            source: { kind: "inline", evidence: complete },
            view: input.view ?? { kind: "summary" },
          },
          undefined,
          cliPublicationInvocation().agentBudgetSeed,
        )
      : ok(budgeted ?? complete);
  if (!delivered.ok)
    return err({
      error: delivered.error.retainPartialObservation(complete),
      committed: false,
      viewRefused: true,
    });
  const selected =
    input.detail === "summary" &&
    (complete.caller_input_path !== undefined ||
      complete.caller_input_paths !== undefined)
      ? withEvidenceCallerInputPath(
          delivered.value,
          complete.caller_input_path,
          complete.caller_input_paths,
        )
      : delivered.value;
  const [
    { analysisEvidenceSources },
    { createEvidenceBundle, createImmutableEvidenceBundle },
  ] = await Promise.all([
    import("../application/AnalysisEvidenceSources.js"),
    import("../domain/evidenceBundle.js"),
  ]);
  const inspectionSources = analysisEvidenceSources(complete);
  if (!inspectionSources.ok)
    return err({
      error: inspectionSources.error,
      committed: false,
      delivered: selected,
    });
  const records = [
    ...indexEvidenceById([
      ...(input.sourceEvidence ?? []),
      ...inspectionSources.value,
    ]).values(),
  ];
  const bundle = records.every(isImmutableEvidence)
    ? createImmutableEvidenceBundle(records)
    : createEvidenceBundle(records);
  return ok({
    complete,
    delivered: selected,
    bundle,
    summarized,
    budgeted: budgeted !== undefined,
  });
};

const publishPreparedEvidence = async (
  prepared: PreparedCliEvidence,
  evidenceOutput: string,
  input: CliEvidencePublication,
): Promise<
  Result<
    {
      readonly delivered: Evidence;
      readonly receipt: ReturnType<typeof bundleReceipt<number>>;
      readonly summarized: boolean;
      readonly budgeted: boolean;
    },
    CliEvidencePublicationFailure
  >
> => {
  const { evidenceDeliveryCommitted, publishEvidenceDelivery } =
    await import("../application/EvidenceBundleCommands.js");
  const published = await publishEvidenceDelivery({
    bundle: prepared.bundle,
    complete: prepared.complete,
    delivered: prepared.delivered,
    outputPath: absoluteCallerPath(evidenceOutput),
    operation: input.operation,
    signal: input.signal,
  });
  if (!published.ok)
    return err({
      error: published.error,
      committed: evidenceDeliveryCommitted(published.error),
      delivered: prepared.delivered,
    });
  const { path, bytes } = published.value.evidenceBundle;
  const receipt = bundleReceipt(path, bytes, input);
  recordCliEvidencePublication(receipt);
  return ok({
    delivered: published.value.delivered,
    receipt,
    summarized: prepared.summarized,
    budgeted: prepared.budgeted,
  });
};

const publishDeliveredEvidence = async (
  complete: Evidence,
  evidenceOutput: string,
  input: CliEvidencePublication,
  overBudget = false,
) => {
  const budgeted = overBudget ? await overBudgetSummary(complete) : undefined;
  const prepared = await prepareDeliveredEvidence(complete, input, budgeted);
  return prepared.ok
    ? publishPreparedEvidence(prepared.value, evidenceOutput, input)
    : prepared;
};

const revealsSensitiveValue = (
  path: string,
  input: Pick<CliEvidenceDelivery, "sensitiveValues">,
): boolean => explicitValuesOccurIn(path, input.sensitiveValues ?? []);

const safeCallerInputPaths = (
  input: Pick<CliEvidenceDelivery, "callerInputPaths" | "sensitiveValues">,
): CallerInputPaths | undefined => {
  if (input.callerInputPaths === undefined) return undefined;
  const kept = Object.entries(input.callerInputPaths).filter(([, value]) =>
    (typeof value === "string" ? [value] : value).every(
      (path) => !revealsSensitiveValue(path, input),
    ),
  );
  return kept.length === 0 ? undefined : Object.fromEntries(kept);
};

const bundleReceipt = <Bytes extends JsonValue>(
  path: string | undefined,
  bytes: Bytes,
  input: Pick<CliEvidencePublication, "sensitiveValues">,
): { readonly path?: string; readonly bytes: Bytes } => ({
  ...(path === undefined || revealsSensitiveValue(path, input) ? {} : { path }),
  bytes,
});

const publishFailurePartialEvidence = async (
  failure: JsonValue,
  evidenceOutput: string,
  input: CliEvidencePublication,
): Promise<JsonValue> => {
  if (
    isAborted(input.signal) ||
    !isRecord(failure) ||
    failure.code === "cancelled" ||
    !isRecord(failure.details) ||
    failure.details.partial_observation === undefined
  )
    return withUndeliveredSourceClosure(failure, input);
  const details = failure.details;
  const diagnostics = isRecord(details.diagnostics) ? details.diagnostics : {};
  let partial: Evidence;
  try {
    partial = parseEvidence(details.partial_observation);
  } catch {
    return withUndeliveredSourceClosure(failure, input);
  }
  if (partial.operation === input.operation)
    recordCliDeliveredEvidence(partial);
  const overBudget = budgetDelivery(
    partial,
    input,
    failureEnvelopeBytes(failure),
  );
  const published = await publishDeliveredEvidence(
    partial,
    evidenceOutput,
    input,
    overBudget !== undefined,
  );
  const outputPath = absoluteCallerPath(evidenceOutput);
  const bundleDelivery = (): JsonValue | undefined =>
    overBudget === undefined
      ? undefined
      : deliveryJson(
          overBudget({
            kind: "evidence-file",
            path: revealsSensitiveValue(outputPath, input)
              ? undefined
              : outputPath,
          }),
        );
  if (!published.ok) {
    const summarized =
      published.error.delivered !== undefined &&
      published.error.delivered.evidence_id !== partial.evidence_id;
    const refusal = refusedPartialPublication(
      failure,
      details,
      published.error,
      input,
      summarized ? bundleDelivery() : undefined,
    );
    return published.error.committed
      ? refusal
      : withUndeliveredSourceClosure(refusal, input);
  }
  const delivery = published.value.budgeted ? bundleDelivery() : undefined;
  return {
    ...failure,
    details: {
      ...details,
      partial_observation: published.value.delivered,
      ...(delivery === undefined
        ? {}
        : { [PARTIAL_OBSERVATION_DELIVERY]: delivery }),
      diagnostics: { ...diagnostics, evidence_bundle: published.value.receipt },
    },
  };
};

const publishRefusedViewParent = async (
  failure: JsonValue,
  parent: Evidence,
  evidenceOutput: string,
  input: CliEvidencePublication,
): Promise<JsonValue> => {
  const reported =
    isRecord(failure) && isRecord(failure.details)
      ? failure.details.reported_limits
      : undefined;
  if (!isRecord(reported)) return withUndeliveredSourceClosure(failure, input);
  const { evidence_reference: reference, ...limits } = reported;
  if (
    !isRecord(reference) ||
    reference.kind !== "retained-evidence" ||
    reference.evidence_id !== parent.evidence_id
  )
    return withUndeliveredSourceClosure(failure, input);

  const { view: _view, ...publication } = input;
  const result = await publishFailurePartialEvidence(failure, evidenceOutput, {
    ...publication,
    detail: "complete",
  });
  if (!isRecord(result) || !isRecord(result.details)) return result;

  const { partial_observation: inline, ...details } = result.details;
  const receipt = isRecord(details.diagnostics)
    ? details.diagnostics.evidence_bundle
    : undefined;
  const path = isRecord(receipt) ? receipt.path : undefined;
  const source =
    typeof path === "string"
      ? { kind: "evidence-file", path, evidence_id: parent.evidence_id }
      : undefined;
  const recovery =
    source === undefined
      ? "Use details.partial_observation as the evidence in an inline source."
      : "Use details.reported_limits.evidence_reference as the source.";
  const { remediation } = result;
  return {
    ...result,
    ...(isRecord(remediation) && typeof remediation.action === "string"
      ? {
          remediation: {
            ...remediation,
            action: `${remediation.action} ${recovery}`,
          },
        }
      : {}),
    details: {
      ...details,
      ...(source === undefined && inline !== undefined
        ? { partial_observation: inline }
        : {}),
      reported_limits:
        source === undefined
          ? limits
          : { ...limits, evidence_reference: source },
    },
  };
};

type JsonObject = { readonly [key: string]: JsonValue };

const refusedPartialPublication = (
  failure: JsonObject,
  details: JsonObject,
  refused: { readonly error: AnalysisError; readonly delivered?: Evidence },
  input: CliEvidencePublication,
  delivery?: JsonValue,
  options: {
    readonly target?: "evidence-output" | "retained-cache";
    readonly recordSha256?: string | undefined;
  } = {},
): JsonValue => {
  const diagnostics = isRecord(details.diagnostics) ? details.diagnostics : {};
  const refusal = projectAnalysisError(
    redactExplicitFailure(refused.error, input.sensitiveValues ?? []),
  );
  const refusalDetails: JsonObject = isRecord(refusal.details)
    ? refusal.details
    : {};
  const receipt = committedReceipt(refusalDetails, input, options.recordSha256);
  const cleanupIncomplete = refusalDetails.cleanup === "incomplete";
  const destination =
    options.target === "retained-cache"
      ? "the retained-Evidence cache"
      : "--evidence_output";
  return {
    ...failure,
    ...(cleanupIncomplete
      ? {
          code: "cleanup_incomplete",
          retryable: refusal.retryable,
          ...(refusal.retry_class === undefined
            ? {}
            : { retry_class: refusal.retry_class }),
          remediation: refusal.remediation,
        }
      : {}),
    details: {
      ...details,
      ...(cleanupIncomplete
        ? {
            ...publicationCleanupDetails(details, refusalDetails),
            execution_failure: details.execution_failure ?? failure.code,
          }
        : {}),
      ...(receipt === undefined || refused.delivered === undefined
        ? {}
        : {
            partial_observation: refused.delivered,
            ...(delivery === undefined
              ? {}
              : { [PARTIAL_OBSERVATION_DELIVERY]: delivery }),
          }),
      diagnostics: {
        ...diagnostics,
        ...(receipt === undefined ? {} : { evidence_bundle: receipt }),
        evidence_bundle_error: {
          code: refusal.code,
          message: refusal.message,
          limitation:
            receipt === undefined
              ? cleanupIncomplete
                ? `The partial Evidence was not published to ${destination} and its staging cleanup remains incomplete; details.resources lists what remains, and it remains complete in details.partial_observation.`
                : `The partial Evidence was not published to ${destination}; it remains complete in details.partial_observation.`
              : cleanupIncomplete
                ? `The partial Evidence was published to ${destination}, but its staging cleanup remains incomplete; details.resources lists what remains.`
                : `The partial Evidence was published to ${destination} before delivery stopped.`,
        },
      },
    },
  };
};

const committedReceipt = (
  refusalDetails: JsonObject,
  input: CliEvidencePublication,
  recordSha256?: string,
): JsonObject | undefined => {
  const withDigest = (receipt: {
    readonly path?: string;
    readonly bytes: JsonValue;
  }): JsonObject => ({
    ...receipt,
    ...(recordSha256 === undefined ? {} : { record_sha256: recordSha256 }),
  });
  if (refusalDetails.published === true && refusalDetails.bytes !== undefined)
    return withDigest(
      bundleReceipt(
        typeof refusalDetails.published_path === "string"
          ? refusalDetails.published_path
          : undefined,
        refusalDetails.bytes,
        input,
      ),
    );
  const later = isRecord(refusalDetails.diagnostics)
    ? refusalDetails.diagnostics.evidence_bundle
    : undefined;
  return isRecord(later)
    ? withDigest(
        bundleReceipt(
          typeof later.path === "string" ? later.path : undefined,
          later.bytes ?? null,
          input,
        ),
      )
    : undefined;
};

const publicationCleanupDetails = (
  details: JsonObject,
  refusalDetails: JsonObject,
): JsonObject => {
  const keep = (key: string) =>
    refusalDetails[key] === undefined || details[key] !== undefined
      ? {}
      : { [key]: refusalDetails[key] };
  const resources = [
    ...(Array.isArray(details.resources) ? details.resources : []),
    ...(Array.isArray(refusalDetails.resources)
      ? refusalDetails.resources
      : []),
  ];
  return {
    ...keep("published"),
    ...keep("published_path"),
    ...keep("bytes"),
    ...keep("cleanup_reason"),
    ...keep("cleanup_report"),
    cleanup: "incomplete",
    resources,
  };
};
