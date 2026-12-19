import type { z } from "zod";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { unknownTarget } from "../../domain/targetIdentity.js";
import { projectAnalysisErrorWithoutCapturedOutput } from "../../domain/analysisErrorProjection.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import { parseAnalysisInput } from "../AnalysisInput.js";
import { isNativeObservationOperation } from "../../domain/native/nativeOperations.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import { readImmutableEvidenceBundle } from "../EvidenceBundleFiles.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "../../domain/analysisView/analysisViewErrors.js";

import { ANALYSIS_VIEW_PROVIDER } from "../../domain/investigationProviders.js";
import type { EvidenceLookup } from "../EvidenceInputResolver.js";
import {
  resolveEvidenceInput,
  resolveSummaryParent,
} from "../EvidenceInputResolver.js";
import { isRetainedViewOperation } from "../../domain/analysisView/retainedViewOperations.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import { analysisInputErrorFromIssues } from "../../domain/inputIssueProjection.js";
import { validateAnalysisViewSubject } from "../../domain/analysisView/analysisViewParent.js";
import {
  safeParseEvidence,
  unsupportedEvidenceFormatError,
} from "../../domain/evidenceValidation.js";
import { isUnsupportedEvidenceFormat } from "../../domain/evidenceFormat.js";
import { withoutDeliveryNote } from "../../domain/sourceClosure.js";
import {
  createEvidence,
  evidenceEnvelopeForAdmission,
  evidenceLocalTarget,
  evidenceSubjectDisplay,
  evidenceSubjectInput,
  evidenceSubjectTarget,
  rebindEvidenceToTargetPath,
  type Evidence,
  type EvidenceSubjectTarget,
} from "../../domain/evidence.js";
import {
  inspectAnalysisViewInputSchema,
  type AnalysisViewRequest,
  type InspectAnalysisViewInput,
} from "../../domain/analysisView/analysisViewRequest.js";
import {
  prepareAnalysisViewProjection,
  sealAnalysisView,
} from "../../domain/analysisView/analysisView.js";
import { formatRecordPageSource } from "../../domain/analysisView/artifactInventoryView.js";
import type { AnalysisViewParent } from "../../domain/analysisView/analysisViewParent.js";
import { readFormatRecordHeaderPage } from "../../artifacts/formatRecordHeaderPage.js";
import { translateArtifactFailure } from "../../resources/index.js";
import type { UnsignedAnalysisView } from "../../domain/analysisView/analysisViewResult.js";
import {
  freezeOwnedJsonTreeSnapshot,
  immutableJsonSnapshotMember,
  isImmutableJsonSnapshot,
} from "../../domain/immutableJson.js";
import { err, ok, type Result } from "../../domain/result.js";
import { currentAgentResultBudget } from "../../domain/agentResultBudget.js";
import { DEFAULT_AGENT_RESULT_BUDGET_BYTES } from "../../domain/analysisResourceLimits.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { viewPageBytesWithDigest } from "../../domain/analysisView/analysisViewPageBudget.js";
import { jsonStringByteLength } from "../../domain/jsonStringByteLength.js";
import {
  readEvidenceFileSource,
  type EvidenceFileReadOptions,
} from "./evidenceFileSource.js";
import {
  requireAnalysisViewRetention,
  type AnalysisViewRetention,
} from "./AnalysisViewRetention.js";

export interface ReadyAnalysisViewInput {
  readonly source: Exclude<
    InspectAnalysisViewInput["source"],
    { kind: "evidence-file" }
  >;
  readonly view: AnalysisViewRequest;
}

export interface AnalysisViewReadOptions extends EvidenceFileReadOptions {
  readonly evidenceBundlePath?: string;
  readonly agentBudgetSeed?: string | undefined;
}

const viewBudgetBytes = (agentBudgetSeed: string | undefined): number =>
  currentAgentResultBudget(agentBudgetSeed)?.bytes ??
  DEFAULT_AGENT_RESULT_BUDGET_BYTES;

export const inspectAnalysisView = async (
  rawInput: unknown,
  lookup?: EvidenceLookup,
  options: AnalysisViewReadOptions = {},
): Promise<Result<Evidence, AnalysisError>> => {
  const parsed = parseAnalysisInput(
    INSPECT_ANALYSIS_VIEW_OPERATION,
    rawInput,
    inspectAnalysisViewInputSchema,
    options.signal,
  );
  if (!parsed.ok) return parsed;
  const budgetBytes = viewBudgetBytes(options.agentBudgetSeed);
  if (options.evidenceBundlePath !== undefined)
    return inspectBundleView(
      parsed.value,
      options.evidenceBundlePath,
      budgetBytes,
      options,
    );
  const source = parsed.value.source;
  if (source.kind === "evidence-file")
    return inspectFileView(
      { ...parsed.value, source },
      lookup,
      budgetBytes,
      options,
    );
  if (pagesFormatRecords(parsed.value.view))
    return inspectFormatRecordPage(
      { ...parsed.value, source },
      lookup,
      budgetBytes,
      options,
    );
  return projectReadyAnalysisView(
    { ...parsed.value, source },
    lookup,
    budgetBytes,
  );
};

const pagesFormatRecords = (view: AnalysisViewRequest): boolean =>
  view.kind === "inventory" && view.collection === "format_record_headers";

const inspectFormatRecordPage = async (
  input: ReadyAnalysisViewInput,
  lookup: EvidenceLookup | undefined,
  budgetBytes: number,
  { signal, resources }: EvidenceFileReadOptions,
): Promise<Result<Evidence, AnalysisError>> => {
  const projection = prepareAnalysisViewProjection(input.view);
  const resolved = resolveAnalysisViewSource(input, lookup, projection);
  if (!resolved.ok) return resolved;
  const parent = resolved.value;
  const target = formatRecordPageSource(analysisViewParentOf(parent));
  if (!target.ok) return target;
  const view = input.view;
  if (view.kind !== "inventory" || view.collection !== "format_record_headers")
    return projectResolvedAnalysisView(input, projection, parent, budgetBytes);
  const project = (
    items: Awaited<ReturnType<typeof readFormatRecordHeaderPage>>,
  ) =>
    projectResolvedAnalysisView(input, projection, parent, budgetBytes, {
      formatRecordPage: { items, total: target.value.total },
    });
  let projected: Result<Evidence, AnalysisError> | undefined;
  try {
    const items = await readFormatRecordHeaderPage(
      {
        path: view.artifact_path,
        format: target.value.format,
        sha256: target.value.sha256,
        start: view.offset,
        limit: view.limit,
        signal,
        resources,
      },
      (completed) => {
        projected = project(completed);
        return projected.ok ? projected.value : undefined;
      },
    );
    projected = project(items);
  } catch (cause: unknown) {
    return err(
      translateArtifactFailure(
        INSPECT_ANALYSIS_VIEW_OPERATION,
        view.artifact_path,
        cause,
      ),
    );
  }
  if (!projected.ok || !signal?.aborted) return projected;
  return err(
    cancelledBy(INSPECT_ANALYSIS_VIEW_OPERATION, signal, {
      partialObservation: projected.value,
    }),
  );
};

const inspectFileView = async (
  input: InspectAnalysisViewInput & {
    readonly source: Extract<
      InspectAnalysisViewInput["source"],
      { kind: "evidence-file" }
    >;
  },
  lookup: EvidenceLookup | undefined,
  budgetBytes: number,
  options: EvidenceFileReadOptions,
): Promise<Result<Evidence, AnalysisError>> => {
  const loaded = await readEvidenceFileSource(
    input.source.path,
    options,
    input.source.evidence_id,
    {
      operation: INSPECT_ANALYSIS_VIEW_OPERATION,
      path: ["source"],
      resolveSelected: (selected, records) => {
        if (input.view.kind === "evidence-json") return ok(selected);
        const parent = resolveSummaryParent(
          selected,
          isRetainedViewOperation,
          (evidenceId) => records(evidenceId) ?? lookup?.(evidenceId),
        );
        if (!parent.ok)
          parent.error.retainDiagnostics({ input_path: ["source"] });
        return parent;
      },
    },
  );
  await dispatchQueuedInterrupts();
  const admitted = cancelledFileViewResult(
    loaded,
    options.signal,
    loaded.ok ? loaded.value : undefined,
  );
  if (!admitted.ok) return admitted;
  const id = admitted.value.evidence_id;
  const retained = {
    ...input,
    source: { kind: "retained-evidence", evidence_id: id },
  } as const;
  const fileLookup: EvidenceLookup = (evidenceId) =>
    evidenceId === id ? admitted.value : lookup?.(evidenceId);
  const projected = pagesFormatRecords(input.view)
    ? await inspectFormatRecordPage(retained, fileLookup, budgetBytes, options)
    : projectReadyAnalysisView(retained, fileLookup, budgetBytes);
  await dispatchQueuedInterrupts();
  if (!projected.ok) return projected;
  return cancelledFileViewResult(projected, options.signal, projected.value);
};

const inspectBundleView = async (
  input: InspectAnalysisViewInput,
  bundlePath: string,
  budgetBytes: number,
  { resources, signal }: EvidenceFileReadOptions,
): Promise<Result<Evidence, AnalysisError>> => {
  if (input.source.kind !== "retained-evidence")
    return err(
      new AnalysisInputError("inspect_analysis_view", undefined, [
        {
          path: ["source", "kind"],
          reason: "invalid_value",
          message:
            "An Evidence bundle needs a retained-evidence source with the exact parent evidence_id; inline Evidence already supplies its source",
        },
      ]),
    );
  const loaded = await readImmutableEvidenceBundle(
    bundlePath,
    signal,
    resources,
    "inspect_analysis_view",
  );
  await dispatchQueuedInterrupts();
  if (!loaded.ok) return loaded;
  const parentId = input.source.evidence_id;
  const admitted = cancelledFileViewResult(
    loaded,
    signal,
    signal?.aborted
      ? loaded.value.records.find((record) => record.evidence_id === parentId)
      : undefined,
  );
  if (!admitted.ok) return admitted;
  const projected = projectReadyAnalysisView(
    { source: input.source, view: input.view },
    (id) => admitted.value.records.find((record) => record.evidence_id === id),
    budgetBytes,
  );
  await dispatchQueuedInterrupts();
  if (!projected.ok) return projected;
  return cancelledFileViewResult(projected, signal, projected.value);
};

const cancelledFileViewResult = <T>(
  result: Result<T, AnalysisError>,
  signal?: AbortSignal,
  completedEvidence?: Evidence,
): Result<T, AnalysisError> => {
  if (!signal?.aborted) return result;
  const cancellation = cancelledBy(
    INSPECT_ANALYSIS_VIEW_OPERATION,
    signal,
    completedEvidence !== undefined
      ? { partialObservation: completedEvidence }
      : {},
  );
  if (!result.ok)
    cancellation.retainSecondaryFailure(result.error, {
      source_error: projectAnalysisErrorWithoutCapturedOutput(result.error),
    });
  return err(
    !result.ok && result.error.cleanupIncomplete
      ? analysisErrorWithCleanupDependencies(
          cancellation,
          result.error,
          INSPECT_ANALYSIS_VIEW_OPERATION,
        )
      : cancellation,
  );
};

export const inspectAnalysisViewValidated = (
  input: ReadyAnalysisViewInput,
  lookup?: EvidenceLookup,
  agentBudgetSeed?: string,
): Result<Evidence, AnalysisError> =>
  projectReadyAnalysisView(input, lookup, viewBudgetBytes(agentBudgetSeed));

const projectReadyAnalysisView = (
  input: ReadyAnalysisViewInput,
  lookup: EvidenceLookup | undefined,
  budgetBytes: number,
): Result<Evidence, AnalysisError> => {
  const projection = prepareAnalysisViewProjection(input.view);
  const resolved = resolveAnalysisViewSource(input, lookup, projection);
  if (!resolved.ok) return resolved;
  return projectResolvedAnalysisView(
    input,
    projection,
    resolved.value,
    budgetBytes,
  );
};

const projectResolvedAnalysisView = (
  input: ReadyAnalysisViewInput,
  projection: ReturnType<typeof prepareAnalysisViewProjection>,
  parent: Evidence,
  budgetBytes: number,
  {
    selectedTarget,
    formatRecordPage,
  }: {
    readonly selectedTarget?: EvidenceSubjectTarget | undefined;
    readonly formatRecordPage?: AnalysisViewParent["formatRecordPage"];
  } = {},
): Result<Evidence, AnalysisError> => {
  const presentation =
    selectedTarget === undefined
      ? parent
      : rebindEvidenceToTargetPath(parent, selectedTarget);
  const viewParent = {
    ...analysisViewParentOf(parent, presentation),
    ...(formatRecordPage === undefined ? {} : { formatRecordPage }),
  };
  const autoPage =
    input.view.kind === "evidence-json" && input.view.limit === undefined;
  let pageBytes = budgetBytes;
  for (;;) {
    const projected = projection.project(viewParent, pageBytes);
    if (!projected.ok) return projected;
    const page = projected.value;
    const identity = validateAnalysisViewSubject(
      parent.subject,
      page.artifact?.sha256,
    );
    if (!identity.ok) return identity;
    if (autoPage && page.kind === "evidence-json" && pageBytes !== 1) {
      const envelope = evidenceEnvelopeForAdmission(
        ...analysisViewEvidenceInput(input, presentation, {
          ...page,
          text: "",
        }),
      );
      const textBudget =
        budgetBytes -
        viewPageBytesWithDigest(
          envelope as unknown as JsonValue,
          Number.POSITIVE_INFINITY,
        );
      if (jsonStringByteLength(page.text, textBudget + 2) - 2 > textBudget) {
        pageBytes = Math.max(1, Math.min(pageBytes - 1, textBudget));
        continue;
      }
    }
    return ok(
      createEvidence(
        ...analysisViewEvidenceInput(
          input,
          presentation,
          sealAnalysisView(page),
        ),
        { immutable: true },
      ),
    );
  }
};

const analysisViewParentOf = (
  parent: Evidence,
  presentation: Evidence = parent,
): AnalysisViewParent => ({
  evidenceId: parent.evidence_id,
  operation: parent.operation,
  predicateType: parent.predicate_type,
  provider: parent.provider,
  analysisProfile: parent.analysis_profile,
  authority: parent.authority,
  environment: parent.environment,
  rawResult: parent.raw_result,
  normalizedResult:
    immutableJsonSnapshotMember(parent, "normalized_result") ??
    parent.normalized_result,
  sealedResult: isImmutableJsonSnapshot(parent),
  subject: presentation.subject,
  limitations: parent.limitations,
  parameters: parent.parameters,
  artifact: viewArtifact(presentation),
  evidence: parent,
});

export const summarizeOverBudgetEvidence = (
  evidence: Evidence,
): Result<Evidence, AnalysisError> => {
  const view = { kind: "summary" } as const;
  const source = {
    kind: "retained-evidence" as const,
    evidence_id: evidence.evidence_id,
  };
  return projectResolvedAnalysisView(
    { source, view },
    prepareAnalysisViewProjection(view),
    evidence,
    viewBudgetBytes(undefined),
    { selectedTarget: evidenceSubjectTarget(evidence.subject) },
  );
};

export const summarizeRetainedAnalysis = (
  evidence: Evidence,
  retention: AnalysisViewRetention,
): Result<Evidence, AnalysisError> =>
  projectRetainedAnalysis(evidence, retention, { kind: "summary" });

export const executeRetainedSummaryOperation = async <
  TOperation extends string,
  TInput extends {
    readonly detail?: "complete" | "summary" | undefined;
    readonly view?: AnalysisViewRequest | undefined;
  },
>(
  service: {
    execute(
      operation: TOperation,
      input: unknown,
      options?: ExecutionOptions,
    ): Promise<Result<Evidence, AnalysisError>>;
  },
  operation: TOperation,
  schema: z.ZodType<TInput>,
  rawInput: unknown,
  retention: AnalysisViewRetention,
  options?: ExecutionOptions,
): Promise<Result<Evidence, AnalysisError>> => {
  const parsed = parseAnalysisInput(
    operation,
    rawInput,
    schema,
    options?.signal,
  );
  if (!parsed.ok) return parsed;
  const { detail, view, ...providerInput } = parsed.value;
  if (detail === "summary") {
    const ready = requireAnalysisViewRetention(operation, retention);
    if (!ready.ok) return ready;
  }
  const executed = await service.execute(operation, providerInput, options);
  return !executed.ok || detail !== "summary"
    ? executed
    : projectRetainedAnalysis(
        executed.value,
        retention,
        view ?? { kind: "summary" },
      );
};

export const projectRetainedAnalysis = (
  evidence: Evidence,
  retention: AnalysisViewRetention,
  view: AnalysisViewRequest,
): Result<Evidence, AnalysisError> => {
  const ready = requireAnalysisViewRetention(evidence.operation, retention);
  if (!ready.ok) return ready;
  const recorded = ready.value.recordEvidence(evidence);
  if (!recorded.ok) return recorded;
  const source = {
    kind: "retained-evidence" as const,
    evidence_id: evidence.evidence_id,
  };
  const retained = resolveEvidenceInput(source, ready.value.evidenceById);
  if (!retained.ok) return retained;
  const projected = projectResolvedAnalysisView(
    { source, view },
    prepareAnalysisViewProjection(view),
    retained.value,
    viewBudgetBytes(undefined),
    { selectedTarget: evidenceSubjectTarget(evidence.subject) },
  );
  if (!projected.ok) projected.error.retainPartialObservation(source);
  return projected;
};

const resolveAnalysisViewSource = (
  { source, view }: ReadyAnalysisViewInput,
  lookup: EvidenceLookup | undefined,
  projection: Pick<
    ReturnType<typeof prepareAnalysisViewProjection>,
    "admitInlineEvidence"
  >,
): Result<Evidence, AnalysisError> => {
  const selected = selectAnalysisViewSource(source, lookup, projection);
  if (!selected.ok || view.kind === "evidence-json") return selected;
  const parent = resolveSummaryParent(
    selected.value,
    isRetainedViewOperation,
    lookup,
  );
  if (!parent.ok) parent.error.retainDiagnostics({ input_path: ["source"] });
  return parent;
};

const selectAnalysisViewSource = (
  source: ReadyAnalysisViewInput["source"],
  lookup: EvidenceLookup | undefined,
  projection: Pick<
    ReturnType<typeof prepareAnalysisViewProjection>,
    "admitInlineEvidence"
  >,
): Result<Evidence, AnalysisError> => {
  if (source.kind === "retained-evidence")
    return resolveEvidenceInput(source, lookup);
  const admitted = projection.admitInlineEvidence(source.evidence);
  if (!admitted.ok) return admitted;
  return authenticateEvidence(source.evidence, ["source", "evidence"], {
    source,
  });
};

const authenticateEvidence = (
  value: unknown,
  path: readonly (string | number)[],
  input: unknown,
): Result<Evidence, AnalysisError> => {
  const parsed = safeParseEvidence(withoutDeliveryNote(value));
  if (parsed.ok) return parsed;
  const cause = parsed.error;
  if (isUnsupportedEvidenceFormat(cause))
    return err(unsupportedEvidenceFormatError(cause));
  return err(
    analysisInputErrorFromIssues(
      INSPECT_ANALYSIS_VIEW_OPERATION,
      cause.issues.map((issue) => ({
        ...issue,
        path: [...path, ...issue.path],
      })),
      input,
      { cause },
    ),
  );
};

const analysisViewEvidenceInput = (
  input: ReadyAnalysisViewInput,
  parent: Evidence,
  result: UnsignedAnalysisView,
) => {
  const subject =
    parent.subject.identity.kind === "unknown"
      ? unknownTarget("derived-from-linked-evidence")
      : evidenceSubjectInput(parent.subject);
  const nativeFunctionView =
    result.kind === "native" ||
    (result.kind === "summary" &&
      result.parent_operation === "analyze_function")
      ? result
      : undefined;
  const nativeObservationView =
    result.kind === "native-observation" ||
    result.kind === "native-context" ||
    result.kind === "native-instruction-references" ||
    (result.kind === "summary" &&
      isNativeObservationOperation(result.parent_operation));
  return [
    subject,
    ANALYSIS_VIEW_PROVIDER,
    {
      predicateType: "rea.analysis-view",
      operation: INSPECT_ANALYSIS_VIEW_OPERATION,
      parameters: {
        parent_evidence_id: parent.evidence_id,
        view: input.view,
      },
      result:
        result.kind === "byte-entropy"
          ? freezeOwnedJsonTreeSnapshot(result)
          : result,
      rawResult: null,
      confidence:
        parent.confidence === "inferred" ||
        result.kind === "environment-state" ||
        result.kind === "environment-coverage" ||
        ((result.kind === "api-surface" ||
          result.kind === "environment-manifest") &&
          result.templated_groups > 0)
          ? "inferred"
          : "derived",
      authority: parent.authority,
      environment: parent.environment,
      limitations: result.limitations,
      ...((nativeFunctionView !== undefined || nativeObservationView) &&
      parent.relationship_coverage !== null
        ? { relationshipCoverage: parent.relationship_coverage }
        : {}),
      locations: [
        ...(result.artifact != null && result.artifact.path.length > 0
          ? [{ kind: "artifact-path" as const, path: result.artifact.path }]
          : []),
        ...(parent.operation === "procedure_pseudo_code"
          ? parent.locations.filter(
              (location) =>
                location.kind !== "artifact-path" ||
                location.path !== result.artifact?.path,
            )
          : []),
        ...(nativeFunctionView !== undefined &&
        nativeFunctionView.procedure_address !== null &&
        nativeFunctionView.procedure_address.length > 0
          ? [
              {
                kind: "address" as const,
                address: nativeFunctionView.procedure_address,
              },
            ]
          : []),
      ],
      evidenceLinks: [parent.evidence_id],
    },
  ] as const;
};

const viewArtifact = (
  evidence: Evidence,
): { readonly path: string; readonly sha256: string } | null => {
  const target = evidenceLocalTarget(evidence);
  const display = evidenceSubjectDisplay(evidence);
  return target === undefined || display === undefined
    ? null
    : { path: display.local_path, sha256: target.sha256 };
};
