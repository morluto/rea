import { setImmediate } from "node:timers/promises";
import type { z } from "zod";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { projectAnalysisErrorWithoutCapturedOutput } from "../../domain/analysisErrorProjection.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import { parseAnalysisInput } from "../AnalysisInput.js";
import { completeProviderEvidence } from "../ProviderOperationExecution.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import { readImmutableEvidenceBundle } from "../EvidenceBundleFiles.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "../../domain/analysisView/analysisViewErrors.js";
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
import {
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
  prepareBinaryLayoutItemProjector,
  prepareJavaScriptApplicationProjector,
  prepareReportArrayProjector,
} from "../../domain/analysisView/analysisView.js";
import {
  admitAnalysisViewParent,
  type AnalysisViewProjection,
} from "../../domain/analysisView/analysisViewProjection.js";
import { prepareArtifactComparisonProjector } from "../../domain/analysisView/artifactComparisonView.js";
import { prepareElfDependenciesProjector } from "../../domain/analysisView/elfDependenciesView.js";
import { prepareEvidenceJsonProjector } from "../../domain/analysisView/evidenceJsonView.js";
import { prepareFileStringsSummaryProjector } from "../../domain/analysisView/fileStringsView.js";
import { EXTRACT_ARTIFACT_OPERATION } from "../../domain/analysisView/artifactExtractionView.js";
import {
  formatRecordPageSource,
  prepareArtifactInventoryProjector,
} from "../../domain/analysisView/artifactInventoryView.js";
import {
  isWasmTextFacet,
  prepareWasmTextProjector,
} from "../../domain/analysisView/wasmArtifactView.js";
import { readFormatRecordHeaderPage } from "../../artifacts/formatRecordHeaderPage.js";
import { translateArtifactFailure } from "../../resources/index.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  readEvidenceFileSource,
  type EvidenceFileReadOptions,
} from "./evidenceFileSource.js";
import {
  requireAnalysisViewRetention,
  type AnalysisViewRetention,
} from "./AnalysisViewRetention.js";
import {
  analysisViewParentOf,
  evidenceSummaryContext,
  projectEvidenceSummary,
  projectPreparedView,
  projectResolvedAnalysisView,
  resolveAnalysisViewSource,
  viewBudgetBytes,
  type ReadyAnalysisViewInput,
} from "./AnalysisViewEvidence.js";

export interface AnalysisViewReadOptions extends EvidenceFileReadOptions {
  readonly evidenceBundlePath?: string;
  readonly agentBudgetSeed?: string | undefined;
}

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
  return projectInterruptibleAnalysisView(
    { ...parsed.value, source },
    lookup,
    budgetBytes,
    { signal: options.signal },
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
    return projectResolvedAnalysisView(input, projection, parent, {
      budgetBytes,
    });
  const project = (
    items: Awaited<ReturnType<typeof readFormatRecordHeaderPage>>,
  ) =>
    projectResolvedAnalysisView(input, projection, parent, {
      budgetBytes,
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
      },
    );
    projected = project(items);
  } catch (cause: unknown) {
    const failure = translateArtifactFailure(
      INSPECT_ANALYSIS_VIEW_OPERATION,
      view.artifact_path,
      cause,
    );
    if (!projected?.ok) return err(failure);
    if (!signal?.aborted)
      return err(failure.retainPartialObservation(projected.value));
    return err(
      analysisErrorWithCleanupDependencies(
        cancelledBy(INSPECT_ANALYSIS_VIEW_OPERATION, signal, {
          partialObservation: projected.value,
        }),
        failure,
        INSPECT_ANALYSIS_VIEW_OPERATION,
      ),
    );
  }
  return projected.ok
    ? cancelledFileViewResult(projected, signal, projected.value)
    : projected;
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
    : await projectInterruptibleAnalysisView(
        retained,
        fileLookup,
        budgetBytes,
        { signal: options.signal, preserveParent: true },
      );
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
  const projected = await projectInterruptibleAnalysisView(
    { source: input.source, view: input.view },
    (id) => admitted.value.records.find((record) => record.evidence_id === id),
    budgetBytes,
    { signal, preserveParent: true },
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

export const inspectAnalysisViewValidatedInterruptibly = (
  input: ReadyAnalysisViewInput,
  lookup: EvidenceLookup | undefined,
  {
    agentBudgetSeed,
    signal,
  }: Pick<AnalysisViewReadOptions, "agentBudgetSeed" | "signal">,
): Promise<Result<Evidence, AnalysisError>> =>
  projectInterruptibleAnalysisView(
    input,
    lookup,
    viewBudgetBytes(agentBudgetSeed),
    {
      signal,
    },
  );

const projectReadyAnalysisView = (
  input: ReadyAnalysisViewInput,
  lookup: EvidenceLookup | undefined,
  budgetBytes: number,
): Result<Evidence, AnalysisError> =>
  projectPreparedView(
    input,
    lookup,
    budgetBytes,
    prepareAnalysisViewProjection(input.view),
  );

const projectInterruptibleAnalysisView = async (
  input: ReadyAnalysisViewInput,
  lookup: EvidenceLookup | undefined,
  budgetBytes: number,
  {
    signal,
    preserveParent = false,
  }: {
    readonly signal: AbortSignal | undefined;
    readonly preserveParent?: boolean;
  },
): Promise<Result<Evidence, AnalysisError>> => {
  const projection = prepareAnalysisViewProjection(input.view);
  const resolved = resolveAnalysisViewSource(input, lookup, projection);
  if (!resolved.ok) return resolved;
  return projectInterruptibleResolvedView(input, projection, resolved.value, {
    budgetBytes,
    signal,
    preserveParent,
  });
};

const projectInterruptibleResolvedView = async (
  input: ReadyAnalysisViewInput,
  projection: AnalysisViewProjection,
  parent: Evidence,
  {
    budgetBytes,
    selectedTarget,
    signal,
    preserveParent = false,
    operation = INSPECT_ANALYSIS_VIEW_OPERATION,
  }: {
    readonly budgetBytes: number;
    readonly selectedTarget?: EvidenceSubjectTarget | undefined;
    readonly signal: AbortSignal | undefined;
    readonly preserveParent?: boolean;
    readonly operation?: string;
  },
): Promise<Result<Evidence, AnalysisError>> => {
  const view = input.view;
  const labviewSectionPage =
    view.kind === "labview-artifact" &&
    view.collection === "sections" &&
    parent.operation === "inspect_labview_artifact";
  const javascriptApplicationView =
    (view.kind === "summary" &&
      parent.operation === "analyze_javascript_application") ||
    view.kind === "javascript" ||
    view.kind === "javascript-facts" ||
    view.kind === "javascript-fact-groups" ||
    view.kind === "page" ||
    view.kind === "item";
  const binaryLayoutNameItem =
    parent.operation === "inspect_binary_layout" &&
    view.kind === "item" &&
    view.collection !== "modules" &&
    "name" in view.selector;
  const artifactComparisonSummary =
    view.kind === "summary" && parent.operation === "compare_artifacts";
  const managedMemberPage =
    view.kind === "managed-members" &&
    parent.operation === "inspect_managed_members";
  const fileStringsSummary =
    view.kind === "summary" && parent.operation === "inspect_file_strings";
  const reportArraySummary =
    view.kind === "summary" &&
    (parent.operation === "inspect_android_package" ||
      parent.operation === "compare_bundles" ||
      parent.operation === "inspect_nuget_nupkg" ||
      parent.operation === "inspect_squirrel_package" ||
      parent.operation === "inspect_deb_package" ||
      parent.operation === "inspect_oci_image_layout" ||
      parent.operation === "inspect_sqlite_database" ||
      parent.operation === "recover_protobuf_descriptors" ||
      parent.operation === "inspect_desktop_application" ||
      parent.operation === "inspect_evtx_archive" ||
      parent.operation === "inspect_devicetree" ||
      parent.operation === "inspect_il2cpp_metadata" ||
      parent.operation === "inspect_python_wheel" ||
      parent.operation === "inspect_nettrace" ||
      parent.operation === "compare_source_to_bundle" ||
      parent.operation === "inventory_managed_features" ||
      parent.operation === "inspect_baml" ||
      parent.operation === "inspect_pe_imports" ||
      parent.operation === "inspect_pe_resources" ||
      parent.operation === "inspect_uniffi_library" ||
      parent.operation === "inspect_vsix_package" ||
      parent.operation === EXTRACT_ARTIFACT_OPERATION);
  const artifactInventorySummary =
    view.kind === "summary" &&
    (parent.operation === "inventory_artifact" ||
      parent.operation === "inspect_artifact");
  const elfDependenciesView =
    view.kind === "elf-dependencies" ||
    (view.kind === "summary" &&
      parent.operation === "inspect_elf_dependencies");
  const wasmTextView =
    view.kind === "wasm" &&
    parent.operation === "inspect_wasm_artifact" &&
    isWasmTextFacet(view.facet);
  if (
    signal === undefined ||
    ((view.kind === "page" || view.kind === "item") &&
      view.collection !== "modules" &&
      !binaryLayoutNameItem) ||
    (!fileStringsSummary &&
      !managedMemberPage &&
      !labviewSectionPage &&
      !reportArraySummary &&
      !elfDependenciesView &&
      view.kind !== "evidence-json" &&
      !javascriptApplicationView &&
      view.kind !== "bundle-comparison" &&
      view.kind !== "file-strings" &&
      view.kind !== "il2cpp-metadata" &&
      view.kind !== "source-to-bundle" &&
      view.kind !== "inventory" &&
      !artifactInventorySummary &&
      !wasmTextView &&
      view.kind !== "artifact-extraction" &&
      view.kind !== "artifact-comparison" &&
      !artifactComparisonSummary)
  )
    return projectResolvedAnalysisView(input, projection, parent, {
      budgetBytes,
      selectedTarget,
    });
  const presentation =
    selectedTarget === undefined
      ? parent
      : rebindEvidenceToTargetPath(parent, selectedTarget);
  const viewParent = analysisViewParentOf(parent, presentation);
  const admitted = admitAnalysisViewParent(viewParent);
  if (!admitted.ok) return admitted;
  const cancelled = () =>
    err(
      cancelledBy(operation, signal, {
        partialObservation: preserveParent ? parent : undefined,
      }),
    );
  const comparisonSteps = artifactComparisonSummary
    ? prepareArtifactComparisonProjector(viewParent, view)
    : undefined;
  if (signal.aborted) return cancelled();
  const steps = elfDependenciesView
    ? prepareElfDependenciesProjector(viewParent, view)
    : binaryLayoutNameItem
      ? prepareBinaryLayoutItemProjector(viewParent, view)
      : fileStringsSummary
        ? prepareFileStringsSummaryProjector(viewParent, view)
        : view.kind === "inventory" || artifactInventorySummary
          ? prepareArtifactInventoryProjector(viewParent, view)
          : view.kind === "evidence-json"
            ? prepareEvidenceJsonProjector(parent, view, budgetBytes)
            : javascriptApplicationView
              ? prepareJavaScriptApplicationProjector(viewParent, view)
              : view.kind === "wasm"
                ? prepareWasmTextProjector(viewParent, view)
                : prepareReportArrayProjector(viewParent, view);
  try {
    const readySteps = comparisonSteps ?? steps;
    let step = readySteps.next();
    while (!step.done) {
      if (view.kind === "evidence-json") await setImmediate();
      else await dispatchQueuedInterrupts();
      if (signal.aborted) return cancelled();
      step = readySteps.next();
    }
    if (signal.aborted) return cancelled();
    return projectResolvedAnalysisView(
      input,
      { ...projection, project: step.value ?? projection.project },
      parent,
      { budgetBytes, selectedTarget },
    );
  } finally {
    (comparisonSteps ?? steps).return(undefined as never);
  }
};

export const summarizeOverBudgetEvidence = (
  evidence: Evidence,
): Result<Evidence, AnalysisError> =>
  projectEvidenceSummary(
    evidence,
    prepareAnalysisViewProjection({ kind: "summary" }),
  );

export const summarizeOverBudgetEvidenceCooperatively = (
  evidence: Evidence,
  signal?: AbortSignal,
): Promise<Result<Evidence, AnalysisError>> => {
  const { input, options } = evidenceSummaryContext(evidence);
  return projectInterruptibleResolvedView(
    input,
    prepareAnalysisViewProjection(input.view),
    evidence,
    { ...options, signal, preserveParent: true, operation: evidence.operation },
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
  if (!executed.ok || detail !== "summary") return executed;
  return projectCompletedRetainedAnalysis(
    executed.value,
    retention,
    view ?? { kind: "summary" },
    options?.signal,
  );
};

export const projectCompletedRetainedAnalysis = async (
  evidence: Evidence,
  retention: AnalysisViewRetention,
  view: AnalysisViewRequest,
  signal: AbortSignal | undefined,
): Promise<Result<Evidence, AnalysisError>> => {
  if (signal !== undefined && !signal.aborted) await dispatchQueuedInterrupts();
  const completed = completeProviderEvidence(evidence, signal);
  if (!completed.ok) return completed;
  const retained = retainViewParent(completed.value, retention);
  if (!retained.ok) return retained;
  const { source, parent, selectedTarget } = retained.value;
  const projected = await projectInterruptibleResolvedView(
    { source, view },
    prepareAnalysisViewProjection(view),
    parent,
    {
      budgetBytes: viewBudgetBytes(undefined),
      selectedTarget,
      signal,
      operation: evidence.operation,
    },
  );
  if (!projected.ok) projected.error.retainPartialObservation(source);
  return projected;
};

const retainViewParent = (
  evidence: Evidence,
  retention: AnalysisViewRetention,
) => {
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
  return ok({
    source,
    parent: retained.value,
    selectedTarget: evidenceSubjectTarget(evidence.subject),
  });
};

export const projectRetainedAnalysis = (
  evidence: Evidence,
  retention: AnalysisViewRetention,
  view: AnalysisViewRequest,
): Result<Evidence, AnalysisError> => {
  const retained = retainViewParent(evidence, retention);
  if (!retained.ok) return retained;
  const { source, parent, selectedTarget } = retained.value;
  const projected = projectResolvedAnalysisView(
    { source, view },
    prepareAnalysisViewProjection(view),
    parent,
    {
      budgetBytes: viewBudgetBytes(undefined),
      selectedTarget,
    },
  );
  if (!projected.ok) projected.error.retainPartialObservation(source);
  return projected;
};
