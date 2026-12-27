import { isRecord } from "../kernel/isRecord.js";
import { unknownTarget } from "../domain/targetIdentity.js";
import { AnalysisWorkScope } from "../ports/AnalysisWorkScope.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import { jsonStringByteLength } from "../domain/jsonStringByteLength.js";
import {
  completedOperationEvidence,
  carrySessionExecutionProvenance,
} from "./binary/SessionEvidenceReuse.js";
import { REA_WORKFLOW_PROVIDER } from "../domain/investigationProviders.js";
import {
  workflowAnalysisProfile,
  workflowAnalysisProfileParameters,
} from "./WorkflowAnalysisProfile.js";
import type {
  AnalysisExecution,
  AnalysisOperation,
  AnalysisOperationPort,
} from "../ports/AnalysisProvider.js";
import { err, ok, type Result } from "../domain/result.js";
import { cancelledBy } from "../domain/analysisErrorCore.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";
import type { EnhancedResult } from "./EnhancedToolTypes.js";
import type { AnalysisProfileCommitment } from "../domain/analysisProfile.js";
import type {
  AnalysisError,
  PartialObservationEnvelope,
} from "../domain/analysisErrorBase.js";
import type { WorkflowSnapshotRecordInput } from "./binary/BinarySessionRecords.js";
import {
  analysisProfileSchema,
  committedProviderSchema,
} from "../domain/analysisProfile.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import {
  createEvidence,
  evidenceEnvelopeForAdmission,
  type Evidence,
  type EvidenceLocation,
} from "../domain/evidence.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { UnknownRegistryPort } from "./investigation/InvestigationRecordPort.js";
import { UnknownRegistryError } from "../domain/unknownRegistryError.js";
import { EvidenceLedger } from "./investigation/EvidenceLedger.js";
import {
  recordEvidenceSources,
  retainAnalysisResultSources,
  withEvidenceSources,
  type AnalysisResultWithSources,
} from "./investigation/recordEvidenceSources.js";
import { preserveCompletedSourceEvidence } from "./investigation/sourcePublicationRecovery.js";
import {
  admitInvestigationAuthentication,
  type RecoveryAdmission,
} from "./investigation/InvestigationRetention.js";
import { estimateJsonStorage } from "./JsonAuthenticationHeadroom.js";
import { workflowUnknownInput } from "./investigation/WorkflowUnknown.js";
import {
  renderSourceLimitations,
  sourceLimitationGroupKey,
  sourceLimitationKey,
  type SourceLimitation,
} from "./SourceLimitations.js";

export interface ComposedLimitationBudget {
  readonly perItemOperations: ReadonlySet<AnalysisOperation>;
  readonly maxDistinct: number;
  readonly maxBytes?: number;
  readonly retainedIn: string;
}

const DECOMPILE_ALL_LIMITATIONS: ComposedLimitationBudget = {
  perItemOperations: new Set(["procedure_info", "procedure_pseudo_code"]),
  maxDistinct: 8,
  retainedIn:
    "decompile-index.json keeps the latest record for each function; decompile-journal.jsonl keeps each attempt and its caveats",
};

export const composedLimitationBudget = (
  operation: string,
): ComposedLimitationBudget | undefined =>
  operation === "decompile_all" ? DECOMPILE_ALL_LIMITATIONS : undefined;

export interface ComposedWorkflowObservation {
  readonly result: JsonValue;
  readonly limitations: readonly string[];
  readonly cachePolicy?: "live";
  readonly evidenceLinks?: readonly string[];
}

export type ComposedWorkflowResult =
  AnalysisResultWithSources<ComposedWorkflowObservation> & {
    readonly partial?: ComposedWorkflowObservation;
  };

export interface WorkflowAnalysisPort extends AnalysisOperationPort {
  recordItemLimitations?(
    operation: AnalysisOperation,
    execution: Pick<AnalysisExecution, "provider" | "limitations">,
  ): void;
}

export const executeComposedWorkflow = async (
  analysis: AnalysisOperationPort,
  execute: (observed: WorkflowAnalysisPort) => EnhancedResult,
  budget?: ComposedLimitationBudget,
): Promise<ComposedWorkflowResult> => {
  const limitations = new Map<string, SourceLimitation>();
  const evidenceLinks = new Set<string>();
  const sourceLedger = new EvidenceLedger();
  const perItemGroups = new Set<string>();
  let perItemBytes = 0;
  let omittedObservations = 0;
  let cachePolicy: "live" | undefined;
  const workScope = new AnalysisWorkScope();
  const recordLimitations = (
    operation: AnalysisOperation,
    execution: Pick<AnalysisExecution, "provider" | "limitations">,
  ): void => {
    for (const limitation of execution.limitations) {
      const fact = {
        provider: execution.provider,
        operation,
        limitation,
      } satisfies SourceLimitation;
      if (budget?.perItemOperations.has(operation) === true) {
        const maxBytes = budget.maxBytes ?? 8_000;
        const bytes = jsonStringByteLength(limitation, maxBytes);
        if (bytes > maxBytes) {
          omittedObservations += 1;
          continue;
        }
        const group = sourceLimitationGroupKey(fact);
        if (!perItemGroups.has(group)) {
          if (
            perItemGroups.size >= budget.maxDistinct ||
            perItemBytes + bytes > maxBytes
          ) {
            omittedObservations += 1;
            continue;
          }
          perItemGroups.add(group);
          perItemBytes += bytes;
        }
      }
      limitations.set(sourceLimitationKey(fact), fact);
    }
  };
  const observed: WorkflowAnalysisPort = {
    recordItemLimitations: (operation, execution) => {
      if (budget?.perItemOperations.has(operation) === true)
        recordLimitations(operation, execution);
    },
    resourceScope: analysis.resourceScope,
    execute: async (operation, parameters, options) => {
      let execution = await analysis.execute(operation, parameters, {
        ...options,
        workScope,
      });
      if (execution.ok && execution.value.sourceEvidence !== undefined) {
        const recorded = recordEvidenceSources(
          (source) => sourceLedger.record(source),
          execution.value.sourceEvidence,
        );
        if (!recorded.ok) return recorded;
      }
      if (
        execution.ok &&
        options?.retainEvidence === true &&
        execution.value.evidenceId === undefined
      ) {
        const materialized = completedOperationEvidence(
          operation,
          parameters,
          execution.value,
          { target: null },
        );
        if (!materialized.ok) return materialized;
        const source = materialized.value;
        const recorded = recordEvidenceSources(
          (evidence) => sourceLedger.record(evidence),
          [source],
        );
        if (!recorded.ok) return recorded;
        execution = ok(
          carrySessionExecutionProvenance(execution.value, {
            ...execution.value,
            evidenceId: source.evidence_id,
          }),
        );
      }
      if (execution.ok && execution.value.evidenceId !== undefined)
        evidenceLinks.add(execution.value.evidenceId);
      if (execution.ok && execution.value.cachePolicy === "live")
        cachePolicy = "live";
      if (execution.ok && budget?.perItemOperations.has(operation) !== true)
        recordLimitations(operation, execution.value);
      return execution;
    },
  };
  const result = await Promise.resolve()
    .then(() => execute(observed))
    .finally(() => workScope.clear());
  const sources = sourceLedger.recordsForAnalysis();
  if (!result.ok && !("partialResult" in result))
    return withEvidenceSources(result, sources);
  for (const source of sources) evidenceLinks.add(source.evidence_id);
  const observation = (value: JsonValue): ComposedWorkflowObservation => ({
    result: value,
    limitations: [
      ...renderSourceLimitations([...limitations.values()]),
      ...(omittedObservations === 0
        ? []
        : [
            `${omittedObservations} per-item provider limitation observation${omittedObservations === 1 ? " was" : "s were"} omitted from this answer; ${budget?.retainedIn}.`,
          ]),
    ],
    ...(cachePolicy === undefined ? {} : { cachePolicy }),
    ...(evidenceLinks.size === 0
      ? {}
      : { evidenceLinks: [...evidenceLinks].sort(compareUnicodeCodePoints) }),
  });
  return withEvidenceSources(
    result.ok
      ? ok(observation(result.value))
      : {
          ok: false as const,
          error: result.error,
          partial: observation(result.partialResult),
        },
    sources,
  );
};

const TRACE_FEATURE_REFERENCE_LIMITATION =
  "Reference queries cover each matched start address and, where the provider supports byte ranges (Ghidra), the rest of a matched string. Interior bytes of procedures are not covered. Empty references and truncated: false do not establish complete reference coverage.";

export interface WorkflowEvidenceInput {
  readonly target: BinaryTarget | undefined;
  readonly operation: AnalysisOperation;
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly result: JsonValue;
  readonly upstreamProfile: AnalysisProfileCommitment | undefined;
  readonly upstreamLimitations: readonly string[];
  readonly upstreamEvidenceLinks?: readonly string[];
}

const WORKFLOW_DERIVATION_LIMITATION = "Derived by an REA composed workflow.";

const workflowLimitations = (operation: AnalysisOperation): readonly string[] =>
  operation === "trace_feature"
    ? [WORKFLOW_DERIVATION_LIMITATION, TRACE_FEATURE_REFERENCE_LIMITATION]
    : [WORKFLOW_DERIVATION_LIMITATION];

const workflowSubject = (target: BinaryTarget | undefined) =>
  target ?? unknownTarget("derived-from-linked-evidence");

export const createWorkflowEvidence = (
  input: WorkflowEvidenceInput,
): Evidence =>
  createEvidence(
    workflowSubject(input.target),
    REA_WORKFLOW_PROVIDER,
    {
      operation: input.operation,
      parameters: input.parameters,
      result: input.result,
      ...(input.upstreamProfile === undefined
        ? {}
        : {
            analysisProfile: workflowAnalysisProfile(
              input.upstreamProfile,
              input.operation,
            ),
          }),
      confidence: "derived",
      ...(input.upstreamEvidenceLinks === undefined
        ? {}
        : { evidenceLinks: input.upstreamEvidenceLinks }),
      limitations: [
        ...workflowLimitations(input.operation),
        ...(input.operation === "batch_decompile"
          ? batchPartialLimitations(input.result)
          : []),
        ...input.upstreamLimitations,
      ],
      ...(input.operation === "batch_decompile"
        ? { locations: batchProcedureLocations(input.result) }
        : {}),
    },
    { callerTarget: input.target },
  );

type WorkflowEvidenceContext = Omit<
  WorkflowEvidenceInput,
  "result" | "upstreamLimitations" | "upstreamEvidenceLinks"
>;

export const createObservedWorkflowEvidence = (
  context: WorkflowEvidenceContext,
  observation: ComposedWorkflowObservation,
): Evidence =>
  createWorkflowEvidence({
    ...context,
    result: observation.result,
    upstreamLimitations: observation.limitations,
    ...(observation.evidenceLinks === undefined
      ? {}
      : { upstreamEvidenceLinks: observation.evidenceLinks }),
  });

const admitWorkflowRecovery = (
  observation: ComposedWorkflowObservation,
  evidenceInput: WorkflowEvidenceContext,
  admitRecovery: RecoveryAdmission,
) => {
  const admissionInput = {
    operation: evidenceInput.operation,
    parameters: evidenceInput.parameters,
    target:
      evidenceInput.target === undefined
        ? null
        : {
            path: evidenceInput.target.path,
            sha256: evidenceInput.target.sha256,
            format: evidenceInput.target.format,
            architecture: evidenceInput.target.architecture ?? null,
          },
    profile: evidenceInput.upstreamProfile ?? null,
    result: observation.result,
    limitations: observation.limitations,
    links: observation.evidenceLinks ?? [],
  };
  const shell = evidenceEnvelopeForAdmission(
    workflowSubject(evidenceInput.target),
    REA_WORKFLOW_PROVIDER,
    {
      operation: evidenceInput.operation,
      parameters: {},
      result: null,
      ...(evidenceInput.upstreamProfile === undefined
        ? {}
        : {
            analysisProfile: {
              provider: REA_WORKFLOW_PROVIDER,
              parameters: workflowAnalysisProfileParameters(
                null,
                evidenceInput.operation,
              ),
              digest: "0".repeat(64),
            },
          }),
      confidence: "derived",
      limitations: workflowLimitations(evidenceInput.operation),
      locations: [],
      evidenceLinks: [],
    },
    evidenceInput.target,
  );
  const additional = estimateJsonStorage([
    observation.result,
    evidenceInput.upstreamProfile ?? null,
    shell,
  ]);
  return admitRecovery(admissionInput, evidenceInput.operation, additional);
};

export const retainComposedWorkflowSources = (
  recordEvidence: Parameters<typeof retainAnalysisResultSources>[1],
  result: Awaited<ReturnType<typeof executeComposedWorkflow>>,
  evidenceInput: WorkflowEvidenceContext,
  evidenceForAnalysis?: (id: string) => Evidence | undefined,
  admitRecovery: RecoveryAdmission = (input, operation, additional) =>
    admitInvestigationAuthentication(input, operation, {}, additional),
): ReturnType<
  typeof retainAnalysisResultSources<Readonly<ComposedWorkflowObservation>>
> => {
  const retained = retainAnalysisResultSources(
    evidenceInput.operation,
    recordEvidence,
    result,
  );
  if (result.ok && !retained.ok) {
    const admitted = admitWorkflowRecovery(
      result.value,
      evidenceInput,
      admitRecovery,
    );
    if (!admitted.ok) {
      retained.error.retainSourcePublication({
        kind: "omitted",
        reason:
          admitted.error._tag === "AnalysisResourceConstraintError"
            ? "insufficient-authentication-headroom"
            : "recovery-input-invalid",
        source_closure: "not-established",
      });
      return retained;
    }
    const evidence = createObservedWorkflowEvidence(
      evidenceInput,
      result.value,
    );
    preserveCompletedSourceEvidence(
      retained.error,
      evidence,
      evidenceForAnalysis,
    );
  }
  return retained;
};

export const retainPartialWorkflowEvidence = (
  outcome: ComposedWorkflowResult,
  context: WorkflowEvidenceContext,
  admitRecovery: RecoveryAdmission = (input, operation, additional) =>
    admitInvestigationAuthentication(input, operation, {}, additional),
): void => {
  if (
    outcome.ok ||
    outcome.partial === undefined ||
    outcome.error.partialObservation !== undefined
  )
    return;
  const admitted = admitWorkflowRecovery(
    outcome.partial,
    context,
    admitRecovery,
  );
  if (!admitted.ok) {
    outcome.error.retainPartialObservation({
      kind: "omitted-observation",
      reason:
        admitted.error._tag === "AnalysisResourceConstraintError"
          ? "insufficient-authentication-headroom"
          : "recovery-input-invalid",
    } satisfies PartialObservationEnvelope);
    return;
  }
  const evidence = createObservedWorkflowEvidence(context, outcome.partial);
  outcome.error.retainPartialObservation(evidence);
};

const batchPartialLimitations = (result: JsonValue): string[] => {
  if (!isRecord(result)) return [];
  const { total, remaining } = result;
  if (
    typeof total !== "number" ||
    typeof remaining !== "number" ||
    remaining <= 0
  )
    return [];
  return [
    `The batch stopped with no retained item result for ${String(remaining)} of ${String(total)} requested addresses; this Evidence covers only the retained items.`,
  ];
};

const batchProcedureLocations = (result: JsonValue): EvidenceLocation[] => {
  if (!isRecord(result) || !Array.isArray(result.items)) return [];
  const addresses = new Set<string>();
  for (const item of result.items) {
    if (!isRecord(item)) continue;
    const procedure = item.procedure;
    if (
      isRecord(procedure) &&
      procedure.status === "resolved" &&
      typeof procedure.address === "string"
    )
      addresses.add(procedure.address);
  }
  return [...addresses].map((address) => ({ kind: "address", address }));
};

export const workflowSnapshotRecord = (
  evidence: Evidence,
  operation: AnalysisOperation,
  bindingProfile: AnalysisProfileCommitment | undefined,
  cachePolicy?: "live",
): WorkflowSnapshotRecordInput | undefined => {
  if (
    evidence.analysis_profile === null ||
    bindingProfile === undefined ||
    cachePolicy === "live"
  )
    return undefined;
  return {
    operation,
    bindingProfile,
    parameters: evidence.parameters,
    execution: {
      result: evidence.normalized_result,
      rawResult: evidence.raw_result,
      provider: committedProviderSchema.parse(evidence.provider),
      analysisProfile: analysisProfileSchema.parse(evidence.analysis_profile),
      limitations: evidence.limitations,
      locations: evidence.locations,
      subject: evidence.subject,
    },
  };
};

interface WorkflowUnknownInput {
  readonly name: string;
  readonly result: JsonValue;
  readonly evidenceId: string;
  readonly recordUnknown: UnknownRegistryPort["recordUnknown"] | undefined;
  readonly evidenceRetained?: boolean;
}

function* recordWorkflowUnknownSteps(
  {
    name,
    result,
    evidenceId,
    recordUnknown,
    evidenceRetained,
  }: WorkflowUnknownInput,
  signal?: AbortSignal,
): Generator<void, Result<null, AnalysisError>> {
  if (
    !["trace_feature", "trace_call_path", "inspect_native_api"].includes(
      name,
    ) ||
    recordUnknown === undefined ||
    !isRecord(result) ||
    !Array.isArray(result.residual_unknowns)
  )
    return { ok: true, value: null };
  const questions = result.residual_unknowns;
  const total = questions.reduce<number>(
    (count, value) => count + (typeof value === "string" ? 1 : 0),
    0,
  );
  let created = 0;
  let existing = 0;
  const stopped = (error: AnalysisError, index: number) =>
    err(
      error.retainWorkflowUnknownPublication({
        evidence_id: evidenceId,
        evidence_retention:
          evidenceRetained === true ? "retained" : "unverified",
        total_questions: total,
        created_questions: created,
        existing_questions: existing,
        next_question_index: index,
      }),
    );
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index];
    if (typeof question !== "string") continue;
    if (signal !== undefined) {
      yield;
      if (signal.aborted) return stopped(cancelledBy(name, signal), index);
    }
    const input = workflowUnknownInput(evidenceId, {
      question,
      severity: "medium",
      domain: name === "inspect_native_api" ? "native-api" : "control-flow",
      required_authority: "shipped-artifact",
      required_confidence: "observed",
      required_environment: null,
      recommended_probes: [
        {
          operation: name,
          rationale:
            name === "inspect_native_api"
              ? "Confirm the unsupported boundary with a capable provider or ABI probe."
              : "Continue with a focused query or another available provider.",
        },
      ],
      relationships: [],
    });
    if (!input.ok) return stopped(input.error, index);
    const recorded = recordUnknown(input.value);
    if (recorded.ok) created += 1;
    else if (
      recorded.error instanceof UnknownRegistryError &&
      recorded.error.reason === "already-exists"
    )
      existing += 1;
    else return stopped(recorded.error, index);
  }
  return { ok: true, value: null };
}

export const recordWorkflowUnknowns = (
  input: WorkflowUnknownInput,
): Result<null, AnalysisError> => {
  const steps = recordWorkflowUnknownSteps(input);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export const recordWorkflowUnknownsForRequest = async (
  input: WorkflowUnknownInput,
  signal: AbortSignal | undefined,
): Promise<Result<null, AnalysisError>> => {
  const steps = recordWorkflowUnknownSteps(input, signal);
  let step = steps.next();
  while (!step.done) {
    await dispatchQueuedInterrupts();
    step = steps.next();
  }
  return step.value;
};
