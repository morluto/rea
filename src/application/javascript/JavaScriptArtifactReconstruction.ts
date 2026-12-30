import { javaScriptSemanticPrecisionControls } from "./JavaScriptSemanticPrecisionControls.js";
import type { JavaScriptMemberMutationAllowance } from "../../domain/javascript/javascriptSemanticWorkAllowance.js";
import { discoverJavaScriptPreloadPaths } from "./JavaScriptPreloadDiscovery.js";
import {
  artifactNameForClassification,
  asarUnpackedPath,
} from "../../domain/artifactNameSelection.js";
import type { AnalysisSettingValues } from "../../domain/analysisSettings.js";
import { currentAnalysisRefusalSpelling } from "../../domain/analysisRefusalSpelling.js";
import { selectedAnalysisSetting } from "../../domain/analysisSettingDefinitions.js";
import { withCacheOutsideInput } from "../../filesystem/cacheWriteScope.js";
import { absoluteCallerPath } from "../../filesystem/callerPath.js";
import {
  DEFAULT_ASAR_HEADER_ADMISSION,
  type AsarHeaderAdmission,
} from "../../config/asarHeaderAdmission.js";
import { constants, type Stats } from "node:fs";
import { buildJavaScriptRouteInventorySteps } from "../../domain/javascript/javascriptRouteInventory.js";
import { access, realpath, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { setImmediate } from "node:timers/promises";

import {
  absoluteArtifactPathBasename,
  type ArtifactResourceScope,
  normalizeArtifactPath,
  unsupportedArtifact,
} from "../../resources/index.js";
import {
  AnalysisAccessDeniedError,
  AnalysisInputError,
  unsupportedTarget,
  unrecognizedTarget,
} from "../../domain/analysisErrorCore.js";
import { createJavaScriptArtifactReader as createReader } from "../../artifacts/javascript/JavaScriptArtifactReader.js";
import {
  JAVASCRIPT_ABSENT_INPUT_OPERATIONS,
  isJavaScriptSourcePath,
  javaScriptAbsentInputDiagnostics,
  javaScriptApplicationInputPresence,
} from "../../domain/javascript/javascriptArtifactFiles.js";
import {
  parseOwnedJavaScriptApplicationAnalysisSteps,
  type AnalyzeJavaScriptApplicationInput,
  type ElectronBoundarySummary,
  type JavaScriptApplicationAnalysisResult as ApplicationResult,
} from "../../domain/javascript/javascriptApplicationAnalysis.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import { ArtifactOperationError } from "../../domain/artifactOperationError.js";
import type { ArtifactInventorySnapshot } from "../../domain/artifactInventorySnapshot.js";
import type { ArtifactInventoryPartialObservation } from "../../domain/artifactPartialObservation.js";
import { analyzeAndAdoptJavaScriptArtifactFiles } from "./JavaScriptArtifactAnalysis.js";
import {
  isSkippedJavaScriptAnalysis,
  javascriptArtifactAnalysisScopes,
} from "./JavaScriptArtifactAnalysisTypes.js";
import type { JavaScriptSourceAnalysisFactory } from "../../ports/javascript/JavaScriptSourceAnalysisFactory.js";
import { JAVASCRIPT_ANALYSIS_RESOURCE_DEFAULTS } from "../../domain/javascript/javascriptAnalysisResourceControls.js";
import { createOwnedJavaScriptApplicationEvidenceCooperatively } from "./JavaScriptApplicationEvidence.js";
import {
  assertReconstructionActive,
  readJavaScriptArtifactFiles,
} from "../../artifacts/javascript/JavaScriptArtifactFiles.js";
import { buildImmutableJavaScriptArtifactGraphSteps } from "./JavaScriptArtifactGraphBuilder.js";
import { scanCanonicalArtifactInventoryInScope } from "../../artifacts/inventory/scanCanonical.js";
import { createJavaScriptNextAppContext } from "./JavaScriptNextAppContext.js";
import { createJavaScriptSemanticGraphProjection } from "./JavaScriptSemanticGraphBuilder.js";
import type { ProgressReporter } from "../../ports/ProgressReporter.js";
import {
  checkpointJavaScriptAnalysis,
  completeJavaScriptAnalysisSteps,
} from "./JavaScriptAnalysisControl.js";

const JAVASCRIPT_SOURCE_PROGRESS_STREAM = "javascript_sources";

export interface JavaScriptArtifactReconstructionResult extends Readonly<
  Omit<
    ApplicationResult,
    "summary" | "statistics" | "integrity_contradictions" | "limitations"
  >
> {
  readonly integrity_contradictions: ArtifactInventorySnapshot["integrity_contradictions"];
  readonly electron_summary: ElectronBoundarySummary;
  readonly statistics: Readonly<ApplicationResult["statistics"]>;
  readonly limitations: readonly string[];
}

interface SelectedInput {
  readonly selectedPath: string;
  readonly path: string;
  readonly metadata: Stats;
}

export const reconstructJavaScriptArtifact = async (
  input: AnalyzeJavaScriptApplicationInput,
  scope: ArtifactResourceScope,
  sourceAnalysis: JavaScriptSourceAnalysisFactory,
  signal?: AbortSignal,
  progress?: ProgressReporter,
  asarHeaderAdmission: AsarHeaderAdmission = DEFAULT_ASAR_HEADER_ADMISSION,
  overrides?: Readonly<Partial<AnalysisSettingValues>>,
  memberMutationAllowance?: JavaScriptMemberMutationAllowance,
): Promise<JavaScriptArtifactReconstructionResult> => {
  const reconstruct = async (
    { selectedPath, path }: SelectedInput,
    format: "asar" | "directory",
  ): Promise<JavaScriptArtifactReconstructionResult> => {
    const reportPhase = async (
      phase: string,
      message: string,
    ): Promise<void> => {
      await progress?.report({
        phase,
        completed: 0,
        total: 1,
        message,
      });
      await checkpointJavaScriptAnalysis(signal);
    };
    const snapshot = await scanCanonicalArtifactInventoryInScope(
      path,
      {
        resourceScope: scope,
        signal,
        integrity: input.integrity_policy,
        asarHeaderAdmission,
      },
      undefined,
      selectedPath,
    );
    if (snapshot.manifest.root_format !== format)
      throw unsupportedArtifact(
        format,
        `Artifact inventory classified ${path} as ${snapshot.manifest.root_format}, not ${format}`,
      );
    const reader = createReader(
      path,
      format,
      asarHeaderAdmission,
      selectedPath,
    );
    const readerOwner = {
      kind: "reader" as const,
      reader,
      resource: `JavaScript artifact reader for ${path}`,
    };
    let readerOpen = true;
    let reconstructionOutcome:
      | {
          readonly kind: "completed";
          readonly result: JavaScriptArtifactReconstructionResult;
        }
      | { readonly kind: "failed"; readonly cause: unknown };
    try {
      await reportPhase(
        "read_javascript_artifacts",
        "Reading inventoried JavaScript application sources",
      );
      const files = await readJavaScriptArtifactFiles(
        reader,
        snapshot,
        scope,
        signal,
        input.source_paths,
        asarHeaderAdmission,
      );
      const earlyCleanup = await scope.release(readerOwner);
      readerOpen = false;
      if (earlyCleanup.kind === "failed")
        throw scope.cleanupFailure({ kind: "completed" }, [earlyCleanup], {
          kind: "artifact-inventory",
          inventory: snapshot,
        });
      assertReconstructionActive(signal);
      if (javaScriptApplicationInputPresence(files, snapshot) === "absent")
        throw unrecognizedTarget(
          OPERATION,
          path,
          snapshot.manifest.root_format,
          "the complete inventory has entries but no JavaScript, HTML, package.json, source map, or nested ASAR inputs; details.diagnostics.entries_by_format lists what it holds",
          {
            diagnostics: javaScriptAbsentInputDiagnostics(files, snapshot),
            related: { operations: [...JAVASCRIPT_ABSENT_INPUT_OPERATIONS] },
          },
        );
      await reportPhase(
        "parse_javascript_sources",
        `Processing ${String(files.files.length - (files.source_selection?.unselected_files ?? 0))} selected application files`,
      );
      const semanticProjection = createJavaScriptSemanticGraphProjection({
        ...(input.max_semantic_unknowns === undefined
          ? {}
          : { totalUnknowns: input.max_semantic_unknowns }),
        ...(input.max_semantic_unknowns_per_file === undefined
          ? {}
          : { fileUnknowns: input.max_semantic_unknowns_per_file }),
        ...(input.max_semantic_nodes === undefined
          ? {}
          : { totalNodes: input.max_semantic_nodes }),
        ...(input.max_semantic_nodes_per_file === undefined
          ? {}
          : { fileNodes: input.max_semantic_nodes_per_file }),
      });
      const heap = selectedAnalysisSetting(
        input.max_heap_mb,
        overrides?.["javascript.max_heap_mb"],
        JAVASCRIPT_ANALYSIS_RESOURCE_DEFAULTS.heapMb,
      );
      const timeout = selectedAnalysisSetting(
        input.analysis_timeout_ms,
        overrides?.["javascript.analysis_timeout_ms"],
        JAVASCRIPT_ANALYSIS_RESOURCE_DEFAULTS.timeoutMs,
      );
      const sourceLimits = {
        ...(input.semantic_precision === undefined
          ? {}
          : { semanticPrecision: input.semantic_precision }),
        ...(memberMutationAllowance === undefined
          ? {}
          : { memberMutationAllowance }),
        heapMb: heap.value,
        heapSource: heap.source,
        timeoutMs: timeout.value,
        timeoutSource: timeout.source,
      };
      const preloads = await discoverJavaScriptPreloadPaths(
        files,
        sourceLimits,
        scope,
        sourceAnalysis,
        signal,
      );
      const worker = await sourceAnalysis(
        sourceLimits,
        files.files.filter(
          (file) => file.kind === "javascript" && file.text.included,
        ).length,
        { scope },
      );
      let outcome!: Awaited<
        ReturnType<typeof analyzeAndAdoptJavaScriptArtifactFiles>
      >;
      let analysisFailure: { readonly cause: unknown } | undefined;
      let cleanupAttempt: Awaited<ReturnType<ArtifactResourceScope["release"]>>;
      try {
        outcome = await analyzeAndAdoptJavaScriptArtifactFiles(
          files,
          worker,
          semanticProjection,
          async (file, completed, total) => {
            assertReconstructionActive(signal);
            const ast =
              javascriptArtifactAnalysisScopes[file.kind]?.authority ===
              "ast-static-analysis";
            await progress?.report({
              phase: ast
                ? "parse_javascript_source"
                : "process_javascript_artifact_metadata",
              completed: 0,
              total: 1,
              message: `${ast ? "Parsing and projecting" : "Processing metadata for"} ${file.path} (${String(completed + 1)}/${String(total)})`,
              stream: JAVASCRIPT_SOURCE_PROGRESS_STREAM,
            });
            assertReconstructionActive(signal);
          },
          signal,
          async (file, phase) => {
            assertReconstructionActive(signal);
            await progress?.report({
              phase: `javascript_worker_${phase}`,
              completed: 0,
              total: 1,
              message: `JavaScript worker ${phase}: ${file.path}`,
              stream: JAVASCRIPT_SOURCE_PROGRESS_STREAM,
            });
            assertReconstructionActive(signal);
          },
          preloads.paths,
          preloads.limitations,
          input.semantic_analysis === "structure-only",
        );
      } catch (cause: unknown) {
        analysisFailure = { cause };
      } finally {
        cleanupAttempt = await scope.release({
          kind: "javascript-source-analysis",
          analysis: worker,
          resource: `JavaScript source analyzer for ${path}`,
        });
      }
      if (analysisFailure !== undefined) {
        if (cleanupAttempt.kind === "failed")
          throw scope.cleanupFailure(
            { kind: "failed", cause: analysisFailure.cause },
            [cleanupAttempt],
          );
        throw analysisFailure.cause;
      }
      let cleanupFailure: AnalysisError | undefined;
      if (cleanupAttempt.kind === "failed") {
        if (!(cleanupAttempt.cause instanceof AnalysisError))
          throw cleanupAttempt.cause;
        cleanupFailure = cleanupAttempt.cause;
      }
      const analysis = outcome.analysis;
      let interruption = outcome.interruption;
      const checkpointCompletedAnalysis = async (): Promise<void> => {
        await setImmediate();
        if (interruption == null && signal?.aborted === true)
          interruption = new ArtifactOperationError(
            OPERATION,
            "cancelled",
            undefined,
            undefined,
            { cause: signal.reason },
          );
      };
      const reportCompletedPhase = async (
        phase: string,
        message: string,
      ): Promise<void> => {
        await checkpointCompletedAnalysis();
        if (interruption == null && cleanupFailure === undefined)
          await progress?.report({ phase, completed: 0, total: 1, message });
        await checkpointCompletedAnalysis();
      };
      await reportCompletedPhase(
        "build_javascript_application_graph",
        "Constructing application and Electron boundary relationships",
      );
      const applicationGraphSteps = buildImmutableJavaScriptArtifactGraphSteps(
        snapshot,
        files,
        analysis,
      );
      await reportCompletedPhase(
        "seal_javascript_application_graph",
        "Sealing the validated application graph",
      );
      const { graph, electronSummary } = await completeJavaScriptAnalysisSteps(
        applicationGraphSteps,
      );
      await reportCompletedPhase(
        "build_javascript_semantic_graph",
        "Binding and validating static semantic relationships",
      );
      const semanticGraphSteps = semanticProjection.finishImmutableSteps(
        snapshot.manifest.root_sha256,
        graph,
        javaScriptSemanticPrecisionControls(analysis.files),
      );
      await reportCompletedPhase(
        "seal_javascript_semantic_graph",
        "Validating and sealing the semantic graph",
      );
      const semanticGraph =
        await completeJavaScriptAnalysisSteps(semanticGraphSteps);
      await checkpointCompletedAnalysis();
      const directoryPaths = new Set(
        snapshot.occurrences
          .filter(({ entry_kind }) => entry_kind === "directory")
          .map(({ logical_path }) => logical_path),
      );
      const nextAppContext = createJavaScriptNextAppContext(
        files,
        analysis.jsonDocuments,
        directoryPaths,
        snapshot.coverage,
      );
      const completed = {
        route_inventory: await completeJavaScriptAnalysisSteps(
          buildJavaScriptRouteInventorySteps([
            ...analysis.files
              .filter(({ file }) => file.kind === "javascript")
              .map(({ file, javascript, analysis_failure }) => ({
                key: file.path,
                next_app_context: nextAppContext(file),
                path: file.path,
                url: null,
                sha256: file.sha256,
                container_sha256: file.container_sha256,
                status:
                  javascript === null || javascript.parse_status === "failed"
                    ? ("unavailable" as const)
                    : javascript.parse_error_count > 0
                      ? ("partial" as const)
                      : ("complete" as const),
                reason: !file.text.included
                  ? file.text.reason
                  : (analysis_failure?.reason ??
                    (javascript === null
                      ? "Source analysis is unavailable"
                      : javascript.parse_status === "failed"
                        ? "Script parsing failed"
                        : javascript.parse_error_count > 0
                          ? "Script parsing recovered from errors"
                          : null)),
                facts: javascript?.routes ?? null,
                route_enumeration_partial:
                  javascript?.analysis_coverage.examination.refused_phase ===
                  "member-mutations",
              })),
            ...files.unavailable_relevant_files
              .filter((file) => file.kind === "javascript")
              .map((file) => ({
                key: file.path,
                next_app_context: nextAppContext(file),
                path: file.path,
                url: null,
                sha256: file.sha256,
                container_sha256: file.container_sha256,
                status: "unavailable" as const,
                reason: "Inventoried JavaScript source bytes are unavailable",
                facts: null,
              })),
          ]),
        ),
        input_path: path,
        format,
        root_artifact_sha256: snapshot.manifest.root_sha256,
        inventory_manifest_id: snapshot.manifest.manifest_id,
        inventory_graph_sha256: snapshot.manifest.graph_sha256,
        integrity_contradictions: snapshot.integrity_contradictions,
        ...(files.source_selection === undefined
          ? {}
          : { source_selection: files.source_selection }),
        graph,
        semantic_graph: semanticGraph,
        electron_summary: electronSummary,
        statistics: {
          relevant_files:
            files.files.length + files.unavailable_relevant_files.length,
          nested_asar_containers: files.containers.length,
          text_bytes_read: files.text_bytes_read,
          invalid_utf8_files: files.invalid_utf8_files,
          parsed_javascript_files: analysis.files.filter(
            ({ javascript }) => javascript !== null,
          ).length,
          skipped_javascript_files: analysis.files.filter(
            isSkippedJavaScriptAnalysis,
          ).length,
          visited_ast_nodes: analysis.visited_ast_nodes,
          findings: analysis.findings,
          modules: analysis.modules,
          parse_failures: analysis.parse_failures,
        },
        limitations: analysis.limitations,
      };
      await checkpointCompletedAnalysis();
      const failure =
        cleanupFailure === undefined
          ? interruption
          : interruption === null
            ? cleanupFailure
            : analysisErrorWithCleanupDependencies(
                interruption,
                cleanupFailure,
                OPERATION,
              );
      if (failure !== null) {
        const { electron_summary: summary, ...application } = completed;
        const partial = await completeJavaScriptAnalysisSteps(
          parseOwnedJavaScriptApplicationAnalysisSteps({
            ...application,
            summary,
            limitations: completed.graph.limitations,
          }),
        );
        const evidence =
          await createOwnedJavaScriptApplicationEvidenceCooperatively(
            input,
            partial,
          );
        throw failure.retainPartialObservation(evidence);
      }
      reconstructionOutcome = { kind: "completed", result: completed };
    } catch (cause: unknown) {
      reconstructionOutcome = { kind: "failed", cause };
    }
    if (readerOpen) {
      const cleanupAttempt = await scope.release(readerOwner);
      if (cleanupAttempt.kind === "failed") {
        const partialObservation: ArtifactInventoryPartialObservation = {
          kind: "artifact-inventory",
          inventory: snapshot,
        };
        throw scope.cleanupFailure(
          reconstructionOutcome,
          [cleanupAttempt],
          partialObservation,
        );
      }
    }
    if (reconstructionOutcome.kind === "failed")
      throw reconstructionOutcome.cause;
    return reconstructionOutcome.result;
  };
  return scope.run(async () => {
    assertReconstructionActive(signal);
    const selected = await resolveSelectedInput(
      absoluteCallerPath(input.input_path),
      signal,
    );
    const format = resolveFormat(
      selected.path,
      selected.metadata,
      input,
      selected.selectedPath,
    );
    const directory =
      format === "asar"
        ? asarUnpackedPath(selected.selectedPath)
        : selected.path;
    return withCacheOutsideInput(directory, () =>
      reconstruct(selected, format),
    );
  });
};

const OPERATION = "analyze_javascript_application";

const resolveSelectedInput = async (
  inputPath: string,
  signal: AbortSignal | undefined,
): Promise<SelectedInput> => {
  try {
    const metadata = await stat(inputPath);
    assertReconstructionActive(signal);
    const path = await realpath(inputPath);
    assertReconstructionActive(signal);
    await access(
      path,
      metadata.isDirectory() ? constants.R_OK | constants.X_OK : constants.R_OK,
    );
    assertReconstructionActive(signal);
    return { selectedPath: inputPath, path, metadata };
  } catch (cause: unknown) {
    const code =
      cause instanceof Error && "code" in cause ? String(cause.code) : "";
    if (code === "EACCES" || code === "EPERM")
      throw new AnalysisAccessDeniedError(OPERATION, inputPath, code, {
        cause,
      });
    if (code === "ENOENT" || code === "ENOTDIR")
      throw new AnalysisInputError(OPERATION, { cause }, [
        {
          path: ["input_path"],
          reason: "invalid_value",
          message: `No file or directory exists at the selected input path (${code}): ${inputPath}`,
        },
      ]);
    if (code === "ELOOP" || code === "ENAMETOOLONG")
      throw new AnalysisInputError(OPERATION, { cause }, [
        {
          path: ["input_path"],
          reason: "invalid_value",
          message: selectedInputResolutionMessage(code, inputPath),
        },
      ]);
    throw cause;
  }
};

const selectedInputResolutionMessage = (
  code: "ELOOP" | "ENAMETOOLONG",
  inputPath: string,
): string =>
  code === "ENAMETOOLONG"
    ? `Selected input path exceeds the host path or component length limit (ENAMETOOLONG): ${inputPath}`
    : `Selected input path could not be resolved because symbolic-link traversal looped or exceeded the host limit (ELOOP): ${inputPath}`;

const singleFileRefusal = (
  inputPath: string,
  resolvedPath: string,
  metadata: Stats,
): AnalysisError => {
  const accepted =
    "JavaScript application analysis accepts only a directory or an .asar file.";
  const filename = basename(resolvedPath);
  if (
    !metadata.isFile() ||
    !isJavaScriptSourcePath(filename) ||
    absoluteArtifactPathBasename(filename) !== undefined
  )
    return unsupportedTarget(
      OPERATION,
      inputPath,
      "file",
      `${accepted} Select an extracted application directory, an app bundle, or an .asar file such as Contents/Resources/app.asar.`,
    );
  const name = normalizeArtifactPath(filename);
  const directory = dirname(resolvedPath);
  const spelling = currentAnalysisRefusalSpelling();
  const recovery = `Select the containing directory ${JSON.stringify(directory)} and name this file in ${spelling.control("source_paths", OPERATION)} as ${JSON.stringify(name)} on ${spelling.call(OPERATION)}. Only the named file is analyzed, but the inventory still covers the whole directory; if that directory is large, select one that holds only the application files.`;
  return unsupportedTarget(
    OPERATION,
    inputPath,
    "file",
    `${accepted} ${recovery}`,
    {
      diagnostics: {
        suggested_arguments: { input_path: directory, source_paths: [name] },
      },
      selectorRecovery: [{ kind: "text", text: recovery }],
    },
  );
};

const resolveFormat = (
  path: string,
  metadata: Stats,
  input: AnalyzeJavaScriptApplicationInput,
  selectedPath: string,
): "asar" | "directory" => {
  const observed = metadata.isDirectory()
    ? "directory"
    : metadata.isFile() &&
        artifactNameForClassification(selectedPath, path)
          .toLowerCase()
          .endsWith(".asar")
      ? "asar"
      : undefined;
  if (observed === undefined)
    throw singleFileRefusal(input.input_path, path, metadata);
  if (input.format !== "auto" && input.format !== observed)
    throw new AnalysisInputError(OPERATION, undefined, [
      {
        path: ["format"],
        reason: "invalid_value",
        message: `Requested ${input.format} input, but the selected input is ${observed === "asar" ? "an .asar file" : "a directory"}: ${input.input_path}`,
        expected: ["auto", observed],
      },
    ]);
  return observed;
};
