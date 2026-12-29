import { pathExists } from "../filesystem/pathExists.js";
import type {
  DirectAnalysisTool,
  DirectEnhancedToolName,
  OneShotOperation,
} from "./oneShotOperationInput.js";
import { admitSelectedAnalysisInput } from "./AnalysisInput.js";
import { completedOperationEvidence } from "./binary/SessionEvidenceReuse.js";
import {
  runInRetainedArtifactScope,
  selectedArtifactDirectory,
} from "./artifacts/ArtifactPathInspection.js";
import type { EspFlashSelection } from "../domain/firmware/espFlashLocation.js";
import type { FunctionBoundsSelection } from "../domain/functionBounds.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { NativeLoadSelection } from "../domain/rawBinary.js";
import { jsonObjectSchema, type JsonValue } from "../domain/jsonValue.js";
import type { DirectAnalysisDependencies } from "./DirectAnalysisDependencies.js";
import type { BinarySession } from "./binary/BinarySession.js";
import type { SessionProviderRoute } from "./binary/SessionProviderRouter.js";
import {
  routeAllowsSnapshotReplay,
  routeProviderIdentity,
} from "./binary/SessionProviderPolicy.js";
import type { ResolvedSessionOpen } from "./binary/BinarySessionOpen.js";
import { silentLogger } from "../logger.js";
import type { Logger } from "pino";
import {
  indexEvidenceById,
  withEvidenceCallerInputPath,
  withEvidenceNormalizedResult,
} from "../domain/evidence.js";
import type { RetainedDatabaseReceipt } from "../domain/engineCloseReport.js";
import { createImmutableEvidenceBundle } from "../domain/evidenceBundle.js";
import { recognizeEvidence } from "../domain/evidenceValidation.js";
import { retainAnalysisResultSources } from "./investigation/recordEvidenceSources.js";
import {
  createInvestigationEvidenceClosureChecker,
  collectInvestigationEvidenceClosure,
} from "./investigation/InvestigationEvidence.js";
import type { Evidence } from "../domain/evidence.js";
import type { NativeToolName } from "../contracts/native/nativeToolContracts.js";
import {
  ARTIFACT_ANALYSIS_OPERATIONS,
  artifactInspectionInputSchema,
  type ArtifactAnalysisOperation,
} from "../contracts/artifactToolContracts.js";
import {
  isManagedToolName,
  managedProviderInputSchemas,
  type ManagedToolName,
} from "../contracts/managed/managedToolContracts.js";
import {
  EvidenceFileError,
  AnalysisSnapshotMismatchError,
  type PublishedEvidenceFile,
} from "../domain/evidenceErrors.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { stat } from "node:fs/promises";
import {
  absoluteCallerPath,
  windowsShellDrivePath,
} from "../filesystem/callerPath.js";
import {
  requestsStandaloneDecompile,
  requiresNativeSourceAdmissionBeforeReplay,
} from "./binary/AnalysisSnapshotCache.js";
import {
  snapshotBindingMismatch,
  snapshotEvidenceForQuery,
} from "../domain/analysisSnapshot.js";
import type { AnalysisProfileCommitment } from "../domain/analysisProfile.js";
import { profilelessNativeDispatchProfile } from "./binary/ProfilelessNativeWorkflowSnapshot.js";
import { err, ok, type Result } from "../domain/result.js";
import type { AnalysisSnapshot } from "../domain/analysisSnapshot.js";
import type { AnalysisExecution } from "../ports/AnalysisProvider.js";
import { createAnalysisExecutionEvidence } from "../domain/analysisObservation.js";
import { REA_WORKFLOW_PROVIDER } from "../domain/investigationProviders.js";
import { workflowAnalysisProfile } from "./WorkflowAnalysisProfile.js";
import type { AnalysisProviderSelector } from "../domain/providerSelection.js";
import { executeWithNativeSymbolSelection } from "./NativeSymbolSelection.js";
import { cancelledBy, CallerAbort } from "../domain/analysisErrorCore.js";
import type { BinaryTargetError } from "../domain/configurationErrors.js";
import {
  directAnalysisCleanupFailure,
  directAnalysisFailure,
  type DirectAnalysisResult,
  managedAnalysisCleanupFailure,
  withSessionCleanup,
} from "./DirectAnalysisCleanup.js";
import { completeProviderEvidence } from "./ProviderOperationExecution.js";
import type { ProgressReporter } from "../ports/ProgressReporter.js";
import { BUNDLE_RESOURCE_OPERATIONS } from "../ports/BundleResourceOperations.js";
import { classifyBinaryTargetFilesystemFailure } from "../domain/binaryTargetFilesystemFailure.js";

const NATIVE_INSPECTION_OPERATIONS: ReadonlySet<string> = new Set([
  "inspect_macho",
  "inspect_signature",
  "list_architectures",
  "inspect_plist",
  "demangle_swift",
] satisfies readonly NativeToolName[]);

const ARTIFACT_ANALYSIS_OPERATION_SET: ReadonlySet<string> = new Set(
  ARTIFACT_ANALYSIS_OPERATIONS,
);
export const runDirectAnalysis = async (
  dependencies: DirectAnalysisDependencies,
  path: string,
  tool: DirectAnalysisTool,
  arguments_: Readonly<Record<string, JsonValue>>,
  options: {
    readonly logger?: Logger;
    readonly snapshotPath?: string | undefined;
    readonly signal?: AbortSignal;
    readonly providerId?: AnalysisProviderSelector;
    readonly loadSelection?: NativeLoadSelection;
    readonly dsymPath?: string;
    readonly espFlash?: EspFlashSelection;
    readonly functionBounds?: FunctionBoundsSelection;
    readonly includeEvidenceSources?: boolean;
    readonly progress?: ProgressReporter;
  } = {},
): Promise<DirectAnalysisResult<Evidence>> =>
  withProcessCancellation(options.signal, async (signal) => {
    const { admitOneShotOperation } =
      await import("./oneShotOperationInput.js");
    const admitted = admitOneShotOperation(tool, arguments_, signal);
    if (!admitted.ok) return directAnalysisFailure(admitted.error, path);
    return runAnalysis(
      dependencies,
      path,
      admitted.value.name,
      admitted.value.input,
      {
        evidenceParameters: arguments_,
        logger: options.logger ?? silentLogger,
        snapshotPath: options.snapshotPath,
        signal,
        ...(options.includeEvidenceSources === true
          ? { includeEvidenceSources: true }
          : {}),
        ...(options.progress === undefined
          ? {}
          : { progress: options.progress }),
        ...targetSelection(options),
        ...(options.providerId === undefined
          ? {}
          : { providerId: options.providerId }),
      },
    );
  });

export interface ArtifactTargetSelection {
  readonly loadSelection?: NativeLoadSelection;
  readonly espFlash?: EspFlashSelection;
  readonly functionBounds?: FunctionBoundsSelection;
}

const targetSelection = (options: {
  readonly loadSelection?: NativeLoadSelection;
  readonly dsymPath?: string;
  readonly espFlash?: EspFlashSelection;
  readonly functionBounds?: FunctionBoundsSelection;
}) => ({
  ...(options.loadSelection === undefined
    ? {}
    : { loadSelection: options.loadSelection }),
  ...(options.dsymPath === undefined ? {} : { dsymPath: options.dsymPath }),
  ...(options.espFlash === undefined ? {} : { espFlash: options.espFlash }),
  ...(options.functionBounds === undefined
    ? {}
    : { functionBounds: options.functionBounds }),
});

export const runProviderAnalysis = async (
  dependencies: DirectAnalysisDependencies,
  ...[path, tool, arguments_, logger = silentLogger, signal, selection]:
    | readonly [
        path: string,
        tool: NativeToolName | ArtifactAnalysisOperation | ManagedToolName,
        arguments_: Readonly<Record<string, JsonValue>>,
        logger?: Logger | undefined,
        signal?: AbortSignal | undefined,
      ]
    | readonly [
        path: string,
        tool: ArtifactAnalysisOperation,
        arguments_: Readonly<Record<string, JsonValue>>,
        logger: Logger | undefined,
        signal: AbortSignal | undefined,
        selection: ArtifactTargetSelection,
      ]
): Promise<DirectAnalysisResult<Evidence>> =>
  withProcessCancellation(signal, async (operationSignal) => {
    const evidenceParameters = { ...arguments_, input_path: path };
    if (isManagedToolName(tool)) {
      const evidence = await managedCallerEvidence(
        dependencies,
        path,
        tool,
        arguments_,
        operationSignal,
      );
      return evidence.ok
        ? evidence
        : directAnalysisFailure(evidence.error, path);
    }
    const admitted =
      tool === "inspect_artifact"
        ? admitSelectedAnalysisInput(
            tool,
            arguments_,
            artifactInspectionInputSchema,
            operationSignal,
          )
        : (await import("./oneShotOperationInput.js")).admitOneShotOperation(
            tool,
            arguments_,
            operationSignal,
          );
    if (!admitted.ok) return directAnalysisFailure(admitted.error, path);
    return runAnalysis(
      dependencies,
      path,
      admitted.value.name,
      admitted.value.input,
      {
        logger,
        snapshotPath: undefined,
        signal: operationSignal,
        evidenceParameters,
        ...targetSelection(selection ?? {}),
        ...(ARTIFACT_ANALYSIS_OPERATION_SET.has(tool)
          ? { createSession: dependencies.createArtifactBinarySession }
          : NATIVE_INSPECTION_OPERATIONS.has(tool)
            ? { createSession: dependencies.createNativeBinarySession }
            : {}),
      },
    );
  });

export const runManagedProviderEvidence = (
  dependencies: Pick<DirectAnalysisDependencies, "createManagedBinarySession">,
  path: string,
  tool: ManagedToolName,
  arguments_: Readonly<Record<string, JsonValue>>,
  signal?: AbortSignal,
): Promise<Result<Evidence, AnalysisError>> =>
  withProcessCancellation(signal, (operationSignal) =>
    managedCallerEvidence(
      dependencies,
      path,
      tool,
      arguments_,
      operationSignal,
    ),
  );

const managedCallerEvidence = async (
  dependencies: Pick<DirectAnalysisDependencies, "createManagedBinarySession">,
  path: string,
  tool: ManagedToolName,
  arguments_: Readonly<Record<string, JsonValue>>,
  operationSignal: AbortSignal,
): Promise<Result<Evidence, AnalysisError>> => {
  const original = await runManagedProviderAnalysis(
    dependencies,
    path,
    tool,
    arguments_,
    { ...arguments_, input_path: path },
    operationSignal,
  );
  await dispatchQueuedInterrupts();
  if (!original.ok)
    return err(retainFinalCancellation(original.error, tool, operationSignal));
  const evidence = withEvidenceCallerInputPath(original.value, path);
  if (operationSignal.aborted)
    return err(
      cancelledBy(tool, operationSignal, {
        partialObservation: evidence,
      }),
    );
  return ok(evidence);
};

export const runManagedProviderExecution = async (
  dependencies: Pick<DirectAnalysisDependencies, "createManagedBinarySession">,
  path: string,
  tool: ManagedToolName,
  signal?: AbortSignal,
  parameters: Readonly<Record<string, JsonValue>> = {},
  recoveryParameters?: Readonly<Record<string, JsonValue>>,
): Promise<Result<AnalysisExecution, AnalysisError>> =>
  withProcessCancellation(signal, async (operationSignal) => {
    const admitted = admitSelectedAnalysisInput(
      tool,
      parameters,
      managedProviderInputSchemas[tool],
      operationSignal,
    );
    if (!admitted.ok) return admitted;
    const session = await dependencies.createManagedBinarySession();
    return withSessionCleanup(
      session,
      async () => {
        const opened = await session.open(path, { signal: operationSignal });
        if (!opened.ok) return opened;
        return recoveryParameters === undefined ||
          session.executeForDirectObservation === undefined
          ? await session.execute(admitted.value.name, admitted.value.input, {
              signal: operationSignal,
            })
          : await session.executeForDirectObservation(
              admitted.value.name,
              admitted.value.input,
              recoveryParameters,
              { signal: operationSignal },
            );
      },
      managedAnalysisCleanupFailure,
    );
  });

const runManagedProviderAnalysis = async (
  dependencies: Pick<DirectAnalysisDependencies, "createManagedBinarySession">,
  path: string,
  tool: ManagedToolName,
  arguments_: Readonly<Record<string, JsonValue>>,
  evidenceParameters: Readonly<Record<string, JsonValue>>,
  signal?: AbortSignal,
): Promise<Result<Evidence, AnalysisError>> => {
  const execution = await runManagedProviderExecution(
    dependencies,
    path,
    tool,
    signal,
    arguments_,
    evidenceParameters,
  );
  if (!execution.ok) return execution;
  const value = execution.value;
  return ok(
    createAnalysisExecutionEvidence(
      tool,
      evidenceParameters,
      value,
      "observed",
      { immutable: true },
    ),
  );
};

const runAnalysis = async (
  dependencies: DirectAnalysisDependencies,
  path: string,
  tool: OneShotOperation,
  arguments_: Readonly<Record<string, JsonValue>>,
  options: {
    readonly logger: Logger;
    readonly snapshotPath: string | undefined;
    readonly signal: AbortSignal;
    readonly evidenceParameters?: Readonly<Record<string, JsonValue>>;
    readonly createSession?: () => BinarySession | Promise<BinarySession>;
    readonly includeEvidenceSources?: boolean;
    readonly progress?: ProgressReporter;
    readonly providerId?: AnalysisProviderSelector;
    readonly loadSelection?: NativeLoadSelection;
    readonly dsymPath?: string;
    readonly espFlash?: EspFlashSelection;
    readonly functionBounds?: FunctionBoundsSelection;
  },
): Promise<DirectAnalysisResult<Evidence>> => {
  const { logger, signal, snapshotPath } = options;
  const evidenceParameters = options.evidenceParameters ?? arguments_;
  let session: BinarySession;
  if (options.createSession !== undefined) {
    session = await options.createSession();
  } else {
    const config = dependencies.readConfiguration();
    if (!config.ok) return config;
    session = await (
      tool === "inspect_native_dispatch_metadata" && snapshotPath === undefined
        ? dependencies.createNativeDispatchBinarySession
        : dependencies.createBinarySession
    )(config.value, logger);
  }
  let publishedSnapshot: PublishedEvidenceFile | undefined;
  let sourceEvidence: readonly Evidence[] | undefined;
  const captureSources = (
    evidence: Evidence,
    supplied: readonly Evidence[] = [],
  ): Result<null, AnalysisError> => {
    if (!options.includeEvidenceSources) return ok(null);
    const records = indexEvidenceById(supplied);
    const collected = collectInvestigationEvidenceClosure(
      {
        evidenceForAnalysis: (id) =>
          records.get(id) ?? session.evidenceForAnalysis(id),
      },
      evidence.evidence_links,
    );
    sourceEvidence = collected.records;
    return collected.result;
  };
  const execute = async (): Promise<Result<Evidence, AnalysisError>> => {
    const inspectDirectory =
      tool === "inspect_artifact"
        ? dependencies.inspectArtifactDirectory
        : undefined;
    const selectedDirectory =
      inspectDirectory !== undefined
        ? await selectedArtifactDirectory(path, signal)
        : ok(undefined);
    if (!selectedDirectory.ok) return selectedDirectory;
    const directory = selectedDirectory.value;
    if (directory !== undefined && inspectDirectory !== undefined) {
      const execution = await runInRetainedArtifactScope(
        session.resourceScope,
        path,
        () =>
          inspectDirectory(
            directory,
            arguments_,
            { signal },
            session.resourceScope,
          ),
      );
      if (!execution.ok) return execution;
      const evidence = withEvidenceCallerInputPath(
        createAnalysisExecutionEvidence(
          tool,
          evidenceParameters,
          execution.value,
          "observed",
        ),
        path,
      );
      const captured = captureSources(evidence, execution.value.sourceEvidence);
      if (!captured.ok)
        return err(captured.error.retainPartialObservation(evidence));
      return ok(evidence);
    }
    let isDirectory = false;
    if (BUNDLE_RESOURCE_OPERATIONS.has(tool)) {
      const inspected = await inspectBundleResourceInput(path);
      if (!inspected.ok) return inspected;
      isDirectory = inspected.value;
    }
    if (BUNDLE_RESOURCE_OPERATIONS.has(tool) && isDirectory) {
      const opened = await session.openBundleResources(path, { signal });
      if (!opened.ok) return opened;
      const execution = await session.execute(tool, arguments_, { signal });
      if (!execution.ok) return execution;
      return ok(
        withEvidenceCallerInputPath(
          createAnalysisExecutionEvidence(
            tool,
            evidenceParameters,
            execution.value,
            "observed",
          ),
          path,
        ),
      );
    }
    const prepared = await prepareSnapshot({
      session,
      path,
      snapshotPath,
      signal,
      ...targetSelection(options),
    });
    if (!prepared.ok) return prepared;
    const { snapshot } = prepared.value;
    let resolvedTarget: ResolvedSessionOpen | undefined;
    if (snapshot !== undefined && prepared.value.target !== undefined) {
      const preview = await session.previewTarget(prepared.value.target, {
        signal,
        snapshot,
        ...targetSelection(options),
        ...(options.providerId === undefined
          ? {}
          : { providerId: options.providerId }),
      });
      if (!preview.ok) return preview;
      resolvedTarget = preview.value;
      const route = preview.value.route;
      const bindingProfile =
        route.profile ?? nativeDispatchBindingProfile(route, tool);
      const evidenceProfile = analysisProfileForRoute(route, tool);
      if (
        bindingProfile !== undefined &&
        evidenceProfile !== undefined &&
        !requiresNativeSourceAdmissionBeforeReplay(
          route.binding?.identity.id,
        ) &&
        tool !== "trace_native_ui_action" &&
        tool !== "decompile_all" &&
        !requestsStandaloneDecompile(tool, arguments_) &&
        routeAllowsSnapshotReplay(route, tool)
      ) {
        const cached = snapshotEvidenceForQuery(snapshot, {
          target: preview.value.target,
          bindingProfile,
          operation: tool,
          parameters: arguments_,
          provider: isWorkflowEvidenceTool(tool)
            ? REA_WORKFLOW_PROVIDER
            : routeProviderIdentity(route, tool),
          evidenceProfile,
        });
        if (cached !== undefined) {
          const records = new Map(
            snapshot.evidence_bundle.records.map((record) => [
              record.evidence_id,
              record,
            ]),
          );
          const checkClosure = createInvestigationEvidenceClosureChecker({
            evidenceForAnalysis: (id) => records.get(id),
          });
          if (checkClosure(cached.evidence_links)) {
            const evidence = withEvidenceCallerInputPath(cached, path);
            const captured = captureSources(
              evidence,
              snapshot.evidence_bundle.records,
            );
            if (!captured.ok)
              return err(captured.error.retainPartialObservation(evidence));
            return ok(evidence);
          }
        }
      }
    }
    const openOptions = {
      signal,
      ...targetSelection(options),
      ...(snapshot === undefined ? {} : { snapshot }),
      ...(options.providerId === undefined
        ? {}
        : { providerId: options.providerId }),
    };
    const opened =
      resolvedTarget === undefined
        ? await session.open(path, openOptions)
        : await session.openResolvedTarget(resolvedTarget, openOptions);
    if (!opened.ok) return opened;
    const evidenceProfile = analysisProfileForEvidence(session, tool);
    const executed = await executeAnalysisTool({
      session,
      openedTarget: opened.value,
      tool,
      arguments: arguments_,
      evidenceParameters,
      signal,
      evidenceProfile,
      saveSnapshot: snapshotPath !== undefined,
      ...(options.progress === undefined ? {} : { progress: options.progress }),
    });
    if (!executed.ok) {
      if (options.includeEvidenceSources) {
        const partial = recognizeEvidence(executed.error.partialObservation);
        if (!partial.ok) executed.error.retainSecondaryFailure(partial.error);
        else if (partial.value !== undefined) {
          const captured = captureSources(partial.value);
          if (!captured.ok)
            executed.error.retainSecondaryFailure(captured.error);
        }
      }
      return executed;
    }
    const { cachePolicy } = executed.value;
    const evidence = withEvidenceCallerInputPath(executed.value.evidence, path);
    const captured = captureSources(evidence);
    if (!captured.ok)
      return err(captured.error.retainPartialObservation(evidence));
    const recorded = session.importEvidenceBundle(
      createImmutableEvidenceBundle([evidence]),
    );
    if (!recorded.ok)
      return err(recorded.error.retainPartialObservation(evidence));
    if (isWorkflowEvidenceTool(tool)) {
      const { recordWorkflowUnknownsForRequest } =
        await import("./WorkflowEvidence.js");
      const unknowns = await recordWorkflowUnknownsForRequest(
        {
          name: tool,
          result: evidence.normalized_result,
          evidenceId: evidence.evidence_id,
          recordUnknown: (unknown) => session.recordUnknown(unknown),
          evidenceRetained: true,
        },
        signal,
      );
      if (!unknowns.ok)
        return err(unknowns.error.retainPartialObservation(evidence));
    }
    if (
      isWorkflowEvidenceTool(tool) &&
      tool !== "trace_native_ui_action" &&
      snapshotPath !== undefined &&
      session.allowsSnapshotReplay(tool)
    ) {
      const { workflowSnapshotRecord } = await import("./WorkflowEvidence.js");
      const workflowRecord = workflowSnapshotRecord(
        evidence,
        tool,
        evidenceProfile,
        cachePolicy,
      );
      if (workflowRecord !== undefined) {
        const recorded = session.recordWorkflowSnapshot(workflowRecord);
        if (!recorded.ok)
          return err(recorded.error.retainPartialObservation(evidence));
      }
    }
    if (!SNAPSHOT_UNWRITTEN_TOOLS.has(tool) && snapshotPath !== undefined) {
      const snapshot = await session.prepareAnalysisSnapshot(tool, signal);
      if (!snapshot.ok)
        return err(snapshot.error.retainPartialObservation(evidence));
      const written = await session.writeAnalysisSnapshot(
        snapshot.value,
        snapshotPath,
        true,
        { signal, operation: tool },
      );
      if (written.ok) publishedSnapshot = written.value;
      else {
        const published =
          written.error instanceof EvidenceFileError
            ? written.error.published
            : undefined;
        if (published?.path !== undefined)
          publishedSnapshot = { path: published.path, bytes: published.bytes };
        const released =
          published !== undefined && (await session.closeFileResources()).ok;
        if (!released || published?.path === undefined)
          return err(written.error.retainPartialObservation(evidence));
      }
    }
    return ok(evidence);
  };
  let retainedDatabase: RetainedDatabaseReceipt | undefined;
  const outcome = await withSessionCleanup<{
    readonly result: Result<Evidence, AnalysisError>;
    readonly cleanupError?: AnalysisError;
  }>(
    session,
    async () => {
      const result = await execute();
      if (
        !result.ok &&
        result.error.sourcePublicationRecovery?.completed.kind ===
          "retained-evidence"
      ) {
        const retained = session.evidenceForAnalysis(
          result.error.sourcePublicationRecovery.completed.evidence_id,
        );
        if (retained !== undefined)
          result.error.sourcePublicationRecovery = {
            ...result.error.sourcePublicationRecovery,
            completed: {
              kind: "inline-evidence",
              retention: "one-shot-session",
              source_closure: "not-established",
              evidence: retained,
            },
          };
      }
      return { result };
    },
    (value, cleanupError) => ({ ...value, cleanupError }),
    {
      onClosed: (report) => {
        retainedDatabase = report?.retained_database;
      },
    },
  );
  await dispatchQueuedInterrupts();
  const result = outcome.result.ok
    ? completeProviderEvidence(
        tool === "decompile_all" && retainedDatabase !== undefined
          ? withEvidenceNormalizedResult(outcome.result.value, {
              ...jsonObjectSchema.parse(outcome.result.value.normalized_result),
              retained_database: retainedDatabase,
            })
          : outcome.result.value,
        signal,
      )
    : err(retainFinalCancellation(outcome.result.error, tool, signal));
  if (!result.ok && retainedDatabase !== undefined)
    result.error.retainDiagnostics({ retained_database: retainedDatabase });
  if (!result.ok && publishedSnapshot !== undefined)
    result.error.retainDiagnostics({
      analysis_snapshot: { ...publishedSnapshot },
    });
  if (outcome.cleanupError !== undefined) {
    if (result.ok && publishedSnapshot !== undefined)
      outcome.cleanupError.retainDiagnostics({
        analysis_snapshot: { ...publishedSnapshot },
      });
    return {
      ...directAnalysisCleanupFailure(result, outcome.cleanupError, path),
      ...(sourceEvidence === undefined ? {} : { sourceEvidence }),
    };
  }
  return {
    ...(result.ok ? result : directAnalysisFailure(result.error, path)),
    ...(sourceEvidence === undefined ? {} : { sourceEvidence }),
  };
};

const retainFinalCancellation = (
  failure: AnalysisError,
  tool: string,
  signal: AbortSignal,
): AnalysisError =>
  signal.aborted
    ? analysisErrorWithCancellation(failure, cancelledBy(tool, signal))
    : failure;

const SNAPSHOT_UNWRITTEN_TOOLS: ReadonlySet<string> = new Set([
  "decompile_all",
  "trace_native_ui_action",
]);

const workflowSnapshotNotSavedLimitation = (reason: string): string =>
  `Not saved for snapshot replay as a composed answer: ${reason}. The snapshot records this Evidence and the source reads it can replay; repeating the call composes the answer again, starting the provider only for reads the snapshot lacks.`;

const executeAnalysisTool = async (input: {
  readonly session: BinarySession;
  readonly openedTarget: BinaryTarget;
  readonly tool: OneShotOperation;
  readonly arguments: Readonly<Record<string, JsonValue>>;
  readonly evidenceParameters: Readonly<Record<string, JsonValue>>;
  readonly signal: AbortSignal;
  readonly evidenceProfile: AnalysisProfileCommitment | undefined;
  readonly saveSnapshot: boolean;
  readonly progress?: ProgressReporter;
}): Promise<
  Result<
    {
      readonly evidence: Evidence;
      readonly cachePolicy?: "live";
    },
    AnalysisError
  >
> => {
  const { session, tool, signal, evidenceProfile } = input;
  if (tool === "analyze_function") {
    const { executeFunctionAnalysisEvidence } =
      await import("./FunctionAnalysisEvidence.js");
    let result = await executeFunctionAnalysisEvidence(
      session,
      input.arguments,
      input.openedTarget,
      {
        signal,
        ...(input.saveSnapshot
          ? { snapshotContext: "one-shot-target" as const }
          : {}),
      },
      {
        admitRecovery: session.admitRecoveryObservation.bind(session),
        evidenceById: (id) => session.evidenceForAnalysis(id),
      },
    );
    result = retainAnalysisResultSources(
      tool,
      (source) => session.recordEvidence(source),
      result,
    );
    return result.ok ? ok({ evidence: result.value }) : result;
  }
  if (isWorkflowEvidenceTool(tool)) {
    const [
      { EnhancedTools },
      {
        composedLimitationBudget,
        executeComposedWorkflow,
        createWorkflowEvidence,
        retainPartialWorkflowEvidence,
      },
    ] = await Promise.all([
      import("./EnhancedTools.js"),
      import("./WorkflowEvidence.js"),
    ]);
    let result = await executeComposedWorkflow(
      session,
      (observed) =>
        new EnhancedTools(observed).execute(
          tool,
          input.arguments,
          signal,
          input.progress,
        ),
      composedLimitationBudget(tool),
    );
    retainPartialWorkflowEvidence(result, {
      target: input.openedTarget,
      operation: tool,
      parameters: input.evidenceParameters,
      upstreamProfile: evidenceProfile,
    });
    result = retainAnalysisResultSources(
      tool,
      (source) => session.recordEvidence(source),
      result,
    );
    if (!result.ok) return result;
    const workflowReplayRefusal = !input.saveSnapshot
      ? undefined
      : SNAPSHOT_UNWRITTEN_TOOLS.has(tool)
        ? `Not saved: ${tool} does not write analysis snapshots, so --snapshot recorded nothing for this call.`
        : session.allowsSnapshotReplay(tool) &&
            evidenceProfile !== undefined &&
            result.value.cachePolicy !== "live"
          ? undefined
          : workflowSnapshotNotSavedLimitation(
              result.value.cachePolicy === "live"
                ? "it depends on live provider answers"
                : "it is not bound to a replayable provider profile",
            );
    const evidence = createWorkflowEvidence({
      target: input.openedTarget,
      operation: tool,
      parameters: input.evidenceParameters,
      result: result.value.result,
      upstreamProfile: evidenceProfile,
      upstreamLimitations:
        workflowReplayRefusal === undefined
          ? result.value.limitations
          : [...result.value.limitations, workflowReplayRefusal],
      ...(result.value.evidenceLinks === undefined
        ? {}
        : { upstreamEvidenceLinks: result.value.evidenceLinks }),
    });
    return ok({
      evidence,
      ...(result.value.cachePolicy === undefined
        ? {}
        : { cachePolicy: result.value.cachePolicy }),
    });
  }
  const executionOptions = {
    signal,
    ...(input.saveSnapshot
      ? { snapshotContext: "one-shot-target" as const }
      : {}),
  };
  const result = await executeWithNativeSymbolSelection(
    session,
    tool,
    input.arguments,
    (arguments_) =>
      session.executeForDirectObservation(
        tool,
        arguments_,
        input.evidenceParameters,
        executionOptions,
      ),
    executionOptions,
  );
  if (!result.ok) return result;
  const evidence = completedOperationEvidence(
    tool,
    input.evidenceParameters,
    result.value,
    {
      target: input.openedTarget,
      admitRecovery: session.admitRecoveryObservation.bind(session),
      evidenceById: (id) => session.evidenceForAnalysis(id),
    },
  );
  return evidence.ok ? ok({ evidence: evidence.value }) : evidence;
};

const withProcessCancellation = async <Value>(
  suppliedSignal: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<Value>,
): Promise<Value> => {
  if (suppliedSignal !== undefined) return operation(suppliedSignal);
  const controller = new AbortController();
  const interrupt = (): void =>
    controller.abort(CallerAbort.forProcessSignal("SIGINT"));
  const terminate = (): void =>
    controller.abort(CallerAbort.forProcessSignal("SIGTERM"));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    return await operation(controller.signal);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
};

const prepareSnapshot = async (options: {
  readonly session: Pick<
    BinarySession,
    "readAnalysisSnapshot" | "resolveTarget"
  >;
  readonly path: string;
  readonly loadSelection?: NativeLoadSelection;
  readonly dsymPath?: string;
  readonly espFlash?: EspFlashSelection;
  readonly functionBounds?: FunctionBoundsSelection;
  readonly snapshotPath: string | undefined;
  readonly signal: AbortSignal;
}): Promise<
  Result<
    { readonly snapshot?: AnalysisSnapshot; readonly target?: BinaryTarget },
    AnalysisError
  >
> => {
  const { path, snapshotPath, session } = options;
  if (snapshotPath === undefined || !(await pathExists(snapshotPath)))
    return ok({});
  const loaded = await session.readAnalysisSnapshot(
    snapshotPath,
    options.signal,
  );
  if (!loaded.ok) return loaded;
  const target = await session.resolveTarget(path, {
    signal: options.signal,
    ...targetSelection(options),
  });
  if (!target.ok) return target;
  const mismatch = snapshotBindingMismatch(
    loaded.value,
    target.value,
    undefined,
  );
  if (mismatch?.target !== undefined)
    return err(
      new AnalysisSnapshotMismatchError(
        "Analysis snapshot target does not match the requested binary",
        mismatch,
      ),
    );
  return ok({ snapshot: loaded.value, target: target.value });
};

const inspectBundleResourceInput = async (
  path: string,
): Promise<Result<boolean, BinaryTargetError>> => {
  const callerPath = absoluteCallerPath(path);
  try {
    return ok((await stat(callerPath)).isDirectory());
  } catch (cause: unknown) {
    const failure = classifyBinaryTargetFilesystemFailure(callerPath, cause, {
      windowsDrivePath: windowsShellDrivePath(path),
    });
    if (failure !== undefined) return err(failure);
    throw cause;
  }
};

const analysisProfileForRoute = (
  route: SessionProviderRoute,
  tool: OneShotOperation,
): AnalysisProfileCommitment | undefined => {
  const profile = route.profile;
  const nativeDispatchProfile =
    profile === null || profile === undefined
      ? nativeDispatchBindingProfile(route, tool)
      : undefined;
  if (profile === null || profile === undefined) {
    if (nativeDispatchProfile === undefined) return undefined;
    return isWorkflowEvidenceTool(tool)
      ? workflowAnalysisProfile(nativeDispatchProfile, tool)
      : nativeDispatchProfile;
  }
  if (isWorkflowEvidenceTool(tool))
    return workflowAnalysisProfile(profile, tool);
  const provider = routeProviderIdentity(route, tool);
  return provider.id === profile.provider.id ? profile : undefined;
};

const nativeDispatchBindingProfile = (
  route: SessionProviderRoute,
  operation: string,
): AnalysisProfileCommitment | undefined => {
  if (operation !== "inspect_native_dispatch_metadata") return undefined;
  return profilelessNativeDispatchProfile(route);
};

const analysisProfileForEvidence = (
  session: BinarySession,
  tool: OneShotOperation,
): AnalysisProfileCommitment | undefined => {
  if (!isWorkflowEvidenceTool(tool)) return session.analysisProfile(tool);
  return session.analysisProfile() ?? session.analysisProfile(tool);
};

const isWorkflowEvidenceTool = (
  tool: OneShotOperation,
): tool is DirectEnhancedToolName =>
  tool === "binary_overview" ||
  tool === "inspect_native_api" ||
  tool === "inspect_procedure_hardware_instructions" ||
  tool === "inspect_native_dispatch_metadata" ||
  tool === "trace_feature" ||
  tool === "trace_native_values" ||
  tool === "trace_native_ui_action" ||
  tool === "decompile_all";
