import type { BinarySessionPort } from "./binary/BinarySessionPort.js";
import type { ValidatedEnhancedCall } from "./EnhancedToolTypes.js";
import { retainAnalysisResultSources } from "./investigation/recordEvidenceSources.js";
import {
  composedLimitationBudget,
  createObservedWorkflowEvidence,
  executeComposedWorkflow,
  recordWorkflowUnknownsForRequest,
  retainComposedWorkflowSources,
  retainPartialWorkflowEvidence,
  workflowSnapshotRecord,
} from "./WorkflowEvidence.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { Evidence } from "../domain/evidence.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";
import type {
  AnalysisOperationPort,
  ExecutionOptions,
} from "../ports/AnalysisProvider.js";

export type WorkflowSession = Pick<
  BinarySessionPort,
  | "activeTarget"
  | "analysisProfile"
  | "recordEvidence"
  | "evidenceForAnalysis"
  | "admitRecoveryObservation"
  | "recordUnknown"
  | "allowsSnapshotReplay"
  | "recordWorkflowSnapshot"
>;

export interface SessionWorkflowOutcome {
  readonly evidence: Evidence;
  readonly recorded?: Result<"added" | "duplicate", AnalysisError>;
}

export type SessionWorkflowRequest = Required<
  Pick<ExecutionOptions, "signal" | "progress">
> & {
  readonly callerParameters: (
    resolved: Readonly<Record<string, JsonValue>>,
  ) => Readonly<Record<string, JsonValue>>;
};

const jsonParameters = (
  input: Readonly<Record<string, JsonValue | undefined>>,
): Record<string, JsonValue> =>
  Object.fromEntries(
    Object.entries(input).filter(
      (entry): entry is [string, JsonValue] => entry[1] !== undefined,
    ),
  );

export const executeSessionWorkflowEvidence = async (
  call: ValidatedEnhancedCall,
  admitted: AnalysisOperationPort,
  session: WorkflowSession | undefined,
  { signal, progress, callerParameters }: SessionWorkflowRequest,
): Promise<Result<SessionWorkflowOutcome, AnalysisError>> => {
  const { name } = call;
  const parameters = callerParameters(jsonParameters(call.input));
  const analysis: AnalysisOperationPort = {
    resourceScope: admitted.resourceScope,
    execute: (operation, operationParameters, options) =>
      admitted.execute(operation, operationParameters, {
        ...options,
        progress,
      }),
  };
  const recordEvidence =
    session === undefined
      ? undefined
      : (evidence: Evidence) => session.recordEvidence(evidence);
  const evidenceInput = {
    target: session?.activeTarget(),
    operation: name,
    parameters,
    upstreamProfile:
      session === undefined
        ? undefined
        : (session.analysisProfile() ?? session.analysisProfile(name)),
  };
  const { EnhancedTools } = await import("./EnhancedTools.js");
  const executed = await executeComposedWorkflow(
    analysis,
    (observed) =>
      new EnhancedTools({
        ...observed,
        isOperationAvailable: admitted.isOperationAvailable,
      }).executeValidated(call, signal, progress),
    composedLimitationBudget(name),
  );
  retainPartialWorkflowEvidence(executed, evidenceInput);
  const result = retainComposedWorkflowSources(
    recordEvidence,
    executed,
    evidenceInput,
    session === undefined ? undefined : (id) => session.evidenceForAnalysis(id),
    session === undefined
      ? undefined
      : (input, operation, additional) =>
          session.admitRecoveryObservation(input, operation, additional),
  );
  if (!result.ok) return result;
  const evidence = createObservedWorkflowEvidence(evidenceInput, result.value);
  if (session === undefined) return ok({ evidence });
  const recorded = session.recordEvidence(evidence);
  if (!recorded.ok) return recorded;
  if (name !== "trace_native_ui_action" && session.allowsSnapshotReplay(name)) {
    const workflowRecord = workflowSnapshotRecord(
      evidence,
      name,
      evidenceInput.upstreamProfile,
      result.value.cachePolicy,
    );
    if (workflowRecord !== undefined) {
      const snapshot = session.recordWorkflowSnapshot(workflowRecord);
      if (!snapshot.ok) return err(snapshot.error);
    }
  }
  const unknowns = await recordWorkflowUnknownsForRequest(
    {
      name,
      result: result.value.result,
      evidenceId: evidence.evidence_id,
      recordUnknown: (unknown) => session.recordUnknown(unknown),
      evidenceRetained: true,
    },
    signal,
  );
  return unknowns.ok ? ok({ evidence, recorded }) : unknowns;
};

export const executeSessionFunctionAnalysis = async (
  input: Readonly<Record<string, JsonValue | undefined>>,
  analysis: AnalysisOperationPort,
  session: WorkflowSession | undefined,
  { signal, progress }: SessionWorkflowRequest,
): Promise<Result<SessionWorkflowOutcome, AnalysisError>> => {
  const { executeFunctionAnalysisEvidence } =
    await import("./FunctionAnalysisEvidence.js");
  const analyzed = retainAnalysisResultSources(
    "analyze_function",
    session === undefined
      ? undefined
      : (evidence) => session.recordEvidence(evidence),
    await executeFunctionAnalysisEvidence(
      analysis,
      jsonParameters(input),
      session?.activeTarget(),
      { signal, progress },
      {
        admitRecovery: session?.admitRecoveryObservation.bind(session),
        evidenceById: session?.evidenceForAnalysis.bind(session),
      },
    ),
  );
  return analyzed.ok ? ok({ evidence: analyzed.value }) : analyzed;
};
