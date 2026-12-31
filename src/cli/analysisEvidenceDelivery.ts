import type { DirectAnalysisResult } from "../application/DirectAnalysisCleanup.js";
import { directAnalysisOutcome } from "./directAnalysisFailure.js";
import { isAborted } from "../domain/analysisErrorCore.js";
import {
  explicitValuesOccurIn,
  redactExplicitText,
} from "../domain/explicitSensitiveValues.js";
import {
  clearCliEvidencePublication,
  cliEvidenceDeliverySettled,
  cliPublicationInvocation,
  recordCliEvidencePublication,
  settleCliEvidenceDelivery,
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
import {
  projectAnalysisError,
  type AnalysisErrorProjection,
} from "../domain/analysisErrorProjection.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { redactExplicitFailure } from "../domain/explicitSensitiveFailure.js";
import { err, ok, type Result } from "../domain/result.js";
import { EvidenceFileError } from "../domain/evidenceErrors.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import {
  cliEvidenceDeliveryInputError,
  type CliDeliveryDetail,
} from "./analysisEvidenceDeliveryOptions.js";
import {
  agentBudgetDelivery,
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
import type {
  SourceClosure,
  SourceClosureRequest,
} from "../application/AnalysisEvidenceSources.js";
import { SOURCE_CLOSURE_FIELD } from "../domain/sourceClosure.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import { isRecord } from "../kernel/isRecord.js";
import {
  CliAnalysisFailure,
  CliOutcome,
  cliAnalysisFailure,
  cliOutcomeFromResult,
} from "../cliLogging.js";
import { bindCliEvidenceCallerPath } from "./cliEvidenceCallerPath.js";

interface CliEvidencePublication {
  readonly snapshotAvailable?: true;
  readonly view?: AnalysisViewRequest;
  readonly operation: string;
  readonly signal: AbortSignal;
  readonly detail: CliDeliveryDetail;
  readonly evidenceOutput: string | undefined;
  readonly callerInputPath?: string;
  readonly additionalInputPaths?: () => readonly string[];
  readonly sourceEvidence?: readonly Evidence[];
  readonly sensitiveValues?: readonly string[];
  readonly rerunRecoversResult?: boolean;
  readonly withoutDeliveryOptions?: true;
}

interface CliEvidenceDelivery extends Omit<
  CliEvidencePublication,
  "additionalInputPaths"
> {
  readonly callerInputPaths?: CallerInputPaths;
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
    ).then(cliOutcomeFromResult);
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
  return publishCliEvidenceOutcome(cliOutcomeFromResult(complete), {
    operation,
    signal,
    detail,
    evidenceOutput,
    ...(input.rerunRecoversResult === undefined
      ? {}
      : { rerunRecoversResult: input.rerunRecoversResult }),
    ...(input.callerInputPath === undefined
      ? {}
      : { callerInputPath: input.callerInputPath }),
    ...(input.callerInputPaths === undefined
      ? {}
      : {
          additionalInputPaths: () =>
            Object.values(input.callerInputPaths ?? {}).flat(),
        }),
    ...(input.sensitiveValues === undefined
      ? {}
      : { sensitiveValues: input.sensitiveValues }),
    ...(input.view === undefined ? {} : { view: input.view }),
    ...(input.sourceEvidence === undefined
      ? {}
      : { sourceEvidence: input.sourceEvidence }),
  });
};

const NOTE_MEMBER_OVERHEAD_BYTES = 1;

const sourceClosureFor = async (
  request: SourceClosureRequest,
  input: CliEvidencePublication,
): Promise<SourceClosure | undefined> => {
  const { analysisSourceClosure } =
    await import("../application/AnalysisEvidenceSources.js");
  return analysisSourceClosure(
    request,
    input.sourceEvidence ?? [],
    input.snapshotAvailable,
  );
};

const withUndeliveredSourceClosure = async (
  failure: AnalysisErrorProjection,
  input: CliEvidencePublication,
): Promise<AnalysisErrorProjection> => {
  if (input.evidenceOutput === undefined) return failure;
  const { details } = failure;
  if (details?.partial_observation === undefined) return failure;
  const closure = await sourceClosureFor(
    {
      kind: "partial",
      observation: details.partial_observation,
      inlineRecords: (input.sensitiveValues?.length ?? 0) === 0,
    },
    input,
  );
  return closure === undefined
    ? failure
    : { ...failure, details: { ...details, source_closure: closure } };
};

export const publishCliAnalysisEvidence = (
  result: DirectAnalysisResult<Evidence>,
  input: CliEvidencePublication,
): Promise<CliOutcome> => {
  const publication: CliEvidencePublication =
    "snapshotAvailable" in result && result.snapshotAvailable
      ? { ...input, snapshotAvailable: true }
      : input;
  const capturedSources = [
    ...(input.sourceEvidence ?? []),
    ...(result.sourceEvidence ?? []),
  ];
  return publishCliEvidenceOutcome(
    directAnalysisOutcome(result),
    capturedSources.length === 0
      ? publication
      : { ...publication, sourceEvidence: capturedSources },
  );
};

export const publishCliEvidenceOutcome = async (
  initial: CliOutcome<JsonValue>,
  input: CliEvidencePublication,
): Promise<CliOutcome> => {
  settleCliEvidenceDelivery();
  const { evidenceOutput } = input;
  const projectFailure = (error: AnalysisError) =>
    projectAnalysisError(
      redactExplicitFailure(error, input.sensitiveValues ?? []),
    );
  if (initial.failure !== undefined) {
    if (!(initial instanceof CliAnalysisFailure)) return initial;
    if (evidenceOutput !== undefined)
      return initial.withProjection(
        await publishFailurePartialEvidence(initial, evidenceOutput, input),
      );
    const partial = await budgetFailurePartialEvidence(initial, input);
    return retainOverBudgetFailure(
      initial.withProjection(partial),
      input,
      initial.projection,
    );
  }
  const complete = parseEvidence(initial.value);
  recordCliDeliveredEvidence(complete);
  const inputError = cliEvidenceDeliveryInputError(input);
  if (inputError !== undefined) {
    inputError.retainPartialObservation(complete);
    return cliAnalysisFailure(projectFailure(inputError));
  }
  const sourceClosure =
    evidenceOutput === undefined
      ? await sourceClosureFor({ kind: "delivered", evidence: complete }, input)
      : undefined;
  const noteBytes =
    sourceClosure === undefined
      ? undefined
      : jsonValueByteLength({
          [SOURCE_CLOSURE_FIELD]: sourceClosure,
        }) - NOTE_MEMBER_OVERHEAD_BYTES;
  const overBudget = budgetDelivery(complete, input, noteBytes);
  if (evidenceOutput === undefined) {
    if (overBudget !== undefined) {
      const summary = await deliverRetainedSummary(
        complete,
        input,
        overBudget,
        projectFailure,
      );
      if (summary !== undefined) return summary;
    }
    return new CliOutcome(
      sourceClosure === undefined
        ? complete
        : { ...complete, source_closure: sourceClosure },
    );
  }
  const outputPath = absoluteCallerPath(evidenceOutput);
  const published = await publishDeliveredEvidence(
    complete,
    evidenceOutput,
    input,
    overBudget !== undefined,
  );
  if (!published.ok) {
    const failure = projectFailure(published.error.error);
    if (published.error.viewRefused === true)
      return cliAnalysisFailure(
        await publishRefusedViewParent(
          failure,
          complete,
          evidenceOutput,
          input,
        ),
      );
    return cliAnalysisFailure(
      published.error.committed
        ? failure
        : await withUndeliveredSourceClosure(failure, input),
    );
  }
  if (!published.value.summarized)
    return new CliOutcome(published.value.delivered);
  const answer = {
    summary: published.value.delivered,
    evidence_bundle: published.value.receipt,
  };
  if (!published.value.budgeted || overBudget === undefined)
    return new CliOutcome(answer);
  return budgetedSummaryOutcome(answer, (withheld) =>
    overBudget(
      {
        kind: "evidence-file",
        path: revealsSensitiveValue(outputPath, input) ? undefined : outputPath,
      },
      withheld,
    ),
  );
};

export const budgetUndeliveredFailure = async (
  outcome: CliOutcome,
  {
    operation,
    signal,
    values,
    inputPaths,
  }: Pick<CliEvidencePublication, "operation" | "signal"> & {
    readonly values: Readonly<Record<string, unknown>>;
    readonly inputPaths: () => readonly string[];
  },
): Promise<CliOutcome> =>
  outcome instanceof CliAnalysisFailure &&
  !cliEvidenceDeliverySettled() &&
  values.sensitiveValue === undefined
    ? publishCliEvidenceOutcome(outcome, {
        operation,
        signal,
        additionalInputPaths: inputPaths,
        detail: values.detail === "complete" ? "complete" : undefined,
        evidenceOutput: undefined,
        rerunRecoversResult: false,
        withoutDeliveryOptions: true,
      })
    : outcome;

const deliverRetainedSummary = async (
  complete: Evidence,
  input: CliEvidencePublication,
  overBudget: OverBudgetDelivery,
  projectFailure: (
    error: AnalysisError,
  ) => ReturnType<typeof projectAnalysisError>,
): Promise<CliOutcome | undefined> => {
  const summary = await overBudgetSummary(complete);
  if (summary === undefined) return undefined;
  const retained = await retainOverBudgetEvidence(
    complete,
    input,
    overBudget({ kind: "not-retained" }).complete_bytes,
    summary,
  );
  if (retained?.ok === false && retained.error.reportError !== undefined)
    return cliAnalysisFailure(projectFailure(retained.error.reportError));
  if (retained?.ok === true)
    return budgetedSummaryOutcome(
      { summary, evidence_bundle: retained.value.receipt },
      (withheld) =>
        cacheFileDelivery(overBudget, input, retained.value, withheld),
    );
  const recovery = rerunRecovery(input, retained?.error.reason);
  return recovery === undefined
    ? undefined
    : budgetedSummaryOutcome({ summary }, (withheld) =>
        overBudget(recovery, withheld),
      );
};

const budgetedSummaryOutcome = (
  answer: { readonly summary: Evidence; readonly evidence_bundle?: unknown },
  delivery: (withheld: boolean) => AgentBudgetDelivery,
): CliOutcome => {
  const delivered = delivery(false);
  const complete = { ...answer, delivery: delivered } as unknown as JsonValue;
  if (
    jsonValueByteLength(complete, delivered.budget_bytes + 1) <=
    delivered.budget_bytes
  )
    return new CliOutcome(complete);
  const { summary: _withheld, ...rest } = answer;
  return new CliOutcome({ ...rest, delivery: delivery(true) });
};

const cacheFileDelivery = (
  overBudget: OverBudgetDelivery,
  input: Pick<CliEvidencePublication, "withoutDeliveryOptions">,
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
      ...(input.withoutDeliveryOptions === undefined
        ? {}
        : { withoutDeliveryOptions: input.withoutDeliveryOptions }),
    },
    withheld,
  );

const rerunRecovery = (
  input: Pick<
    CliEvidencePublication,
    "rerunRecoversResult" | "sensitiveValues"
  >,
  reason: string | undefined,
): AgentBudgetRecovery | undefined => {
  if (input.rerunRecoversResult === false) return undefined;
  return {
    kind: "not-retained",
    ...(reason === undefined
      ? {}
      : { reason: redactExplicitText(reason, input.sensitiveValues ?? []) }),
  };
};

const retainOverBudgetEvidence = async (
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
    inputPaths: [
      ...(input.callerInputPath === undefined ? [] : [input.callerInputPath]),
      ...(input.additionalInputPaths?.() ?? []),
    ],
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
    ...(envelopeBytes === undefined ? {} : { envelope: envelopeBytes }),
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

const failurePartialEvidence = (failure: AnalysisErrorProjection) => {
  const details = failure.details;
  if (details?.partial_observation === undefined) return undefined;
  try {
    return { details, partial: parseEvidence(details.partial_observation) };
  } catch {
    return undefined;
  }
};

const budgetFailurePartialEvidence = async (
  outcome: CliAnalysisFailure,
  input: CliEvidencePublication,
): Promise<AnalysisErrorProjection> => {
  const failure = outcome.projection;
  const found = failurePartialEvidence(failure);
  if (found === undefined) return failure;
  const { details, partial } = found;
  if (partial.operation === input.operation)
    recordCliDeliveredEvidence(partial);
  const overBudget = budgetDelivery(
    partial,
    input,
    failureEnvelopeBytes(outcome.value),
  );
  if (overBudget === undefined) return failure;
  const summary = await overBudgetSummary(partial);
  if (summary === undefined) return failure;
  const retained =
    isAborted(input.signal) || failure.code === "cancelled"
      ? undefined
      : await retainOverBudgetEvidence(
          partial,
          input,
          overBudget({ kind: "not-retained" }).complete_bytes,
          summary,
        );
  if (retained?.ok === false && retained.error.reportError !== undefined) {
    const committedPath =
      retained.error.committed === true &&
      retained.error.committedPath !== undefined &&
      !revealsSensitiveValue(retained.error.committedPath, input)
        ? retained.error.committedPath
        : undefined;
    return refusedPartialPublication(
      failure,
      { error: retained.error.reportError, delivered: summary },
      input,
      {
        target: "retained-cache",
        recordSha256: retained.error.recordSha256,
        delivery:
          retained.error.committed === true
            ? deliveryJson(
                overBudget({ kind: "cache-file", path: committedPath }),
              )
            : undefined,
      },
    );
  }
  if (retained?.ok === true) {
    const diagnostics = isRecord(details.diagnostics)
      ? details.diagnostics
      : {};
    return {
      ...failure,
      details: {
        ...details,
        partial_observation: summary,
        [PARTIAL_OBSERVATION_DELIVERY]: deliveryJson(
          cacheFileDelivery(overBudget, input, retained.value),
        ),
        diagnostics: {
          ...diagnostics,
          evidence_bundle: retained.value.receipt,
        },
      },
    };
  }
  const recovery = rerunRecovery(input, retained?.error.reason);
  if (recovery === undefined) return failure;
  return {
    ...failure,
    details: {
      ...details,
      partial_observation: summary,
      [PARTIAL_OBSERVATION_DELIVERY]: deliveryJson(overBudget(recovery)),
    },
  };
};

const retainOverBudgetFailure = async (
  failure: CliAnalysisFailure,
  input: CliEvidencePublication,
  complete: AnalysisErrorProjection,
): Promise<CliAnalysisFailure> => {
  const invocation = cliPublicationInvocation();
  const { projection } = failure;
  if (
    invocation.retention === undefined ||
    invocation.hasFilterOutput === true ||
    input.detail === "complete" ||
    isAborted(input.signal) ||
    projection.code === "cancelled"
  )
    return failure;
  const budget = currentAgentResultBudget(invocation.agentBudgetSeed);
  if (budget === undefined) return failure;
  const { value } = failure;
  if (jsonValueByteLength(value, budget.bytes + 1) <= budget.bytes)
    return failure;
  const completePartial = complete.details?.partial_observation;
  const retainedFailure =
    completePartial === undefined ||
    completePartial === projection.details?.partial_observation
      ? value
      : {
          ...value,
          details: {
            ...projection.details,
            partial_observation: completePartial,
          },
        };
  const evidence = failureEvidence("cli", input.operation, retainedFailure);
  const retained = await retainOverBudgetEvidence(
    evidence,
    input,
    jsonValueByteLength(evidence),
  );
  if (retained?.ok === false && retained.error.reportError !== undefined)
    return failure.withProjection(
      refusedPartialPublication(
        projection,
        { error: retained.error.reportError },
        input,
        { target: "retained-cache", recordSha256: retained.error.recordSha256 },
      ),
    );
  if (retained?.ok !== true || retained.value.path === undefined)
    return failure;
  const summary = boundedFailureSummary(
    projection,
    budget.bytes - failure.envelopeBytes,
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
  return failure.withProjection(summary);
};

const overBudgetSummary = async (
  complete: Evidence,
): Promise<Evidence | undefined> => {
  const { summarizeDeliveredEvidence } =
    await import("../application/analysisView/DeliveredAnalysisView.js");
  const summary = await summarizeDeliveredEvidence(complete);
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
  const explicitView =
    input.detail === "summary"
      ? await import("../application/analysisView/DeliveredAnalysisView.js")
      : undefined;
  const delivered =
    explicitView === undefined
      ? ok(budgeted ?? complete)
      : await explicitView.inspectDeliveredView(
          complete,
          input.view ?? { kind: "summary" },
          cliPublicationInvocation().agentBudgetSeed,
        );
  if (!delivered.ok)
    return err({
      error: delivered.error.retainPartialObservation(complete),
      committed: false,
      viewRefused: true,
    });
  const selected =
    explicitView !== undefined &&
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
    summarized: explicitView !== undefined || budgeted !== undefined,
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
  outcome: CliAnalysisFailure,
  evidenceOutput: string,
  input: CliEvidencePublication,
): Promise<AnalysisErrorProjection> => {
  const failure = outcome.projection;
  const found =
    isAborted(input.signal) || failure.code === "cancelled"
      ? undefined
      : failurePartialEvidence(failure);
  if (found === undefined) return withUndeliveredSourceClosure(failure, input);
  const { details, partial } = found;
  const diagnostics = isRecord(details.diagnostics) ? details.diagnostics : {};
  if (partial.operation === input.operation)
    recordCliDeliveredEvidence(partial);
  const overBudget = budgetDelivery(
    partial,
    input,
    failureEnvelopeBytes(outcome.value),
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
    const refusal = refusedPartialPublication(failure, published.error, input, {
      delivery: summarized ? bundleDelivery() : undefined,
    });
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
  failure: AnalysisErrorProjection,
  parent: Evidence,
  evidenceOutput: string,
  input: CliEvidencePublication,
): Promise<AnalysisErrorProjection> => {
  const reported = failure.details?.reported_limits;
  if (!isRecord(reported)) return withUndeliveredSourceClosure(failure, input);
  const { evidence_reference: reference, ...limits } = reported;
  if (
    !isRecord(reference) ||
    reference.kind !== "retained-evidence" ||
    reference.evidence_id !== parent.evidence_id
  )
    return withUndeliveredSourceClosure(failure, input);

  const { view: _view, ...publication } = input;
  const result = await publishFailurePartialEvidence(
    cliAnalysisFailure(failure),
    evidenceOutput,
    {
      ...publication,
      detail: "complete",
    },
  );
  if (result.details === undefined) return result;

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
    remediation: {
      ...remediation,
      action: `${remediation.action} ${recovery}`,
    },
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
  failure: AnalysisErrorProjection,
  refused: { readonly error: AnalysisError; readonly delivered?: Evidence },
  input: CliEvidencePublication,
  options: {
    readonly delivery?: JsonValue | undefined;
    readonly target?: "evidence-output" | "retained-cache";
    readonly recordSha256?: string | undefined;
  },
): AnalysisErrorProjection => {
  const details = failure.details ?? {};
  const { delivery } = options;
  const diagnostics = isRecord(details.diagnostics) ? details.diagnostics : {};
  const refusal = projectAnalysisError(
    redactExplicitFailure(refused.error, input.sensitiveValues ?? []),
  );
  const refusalDetails = refusal.details ?? {};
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
