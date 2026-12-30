import {
  artifactFamilyClusteringExecution,
  resolveArtifactFamilyClusteringSources,
} from "../application/artifacts/ArtifactFamilyClusteringEvidence.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import type { AnalysisViewRetention } from "../application/analysisView/AnalysisViewRetention.js";
import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import {
  executeSessionFunctionAnalysis,
  executeSessionWorkflowEvidence,
  type WorkflowSession,
} from "../application/SessionWorkflowEvidence.js";
import { projectManagedApplicationGraphExecution } from "../application/managed/ManagedApplicationGraphService.js";
import { compareManagedMembersExecution } from "../application/managed/ManagedMemberComparisonService.js";
import { verifyManagedNativeBoundariesExecution } from "../application/managed/ManagedNativeVerificationService.js";
import { importManagedReconstructionExecution } from "../application/managed/ManagedReconstructionService.js";
import { compareFunctionEvidenceForRequest } from "../application/investigation/FunctionComparisonEvidence.js";
import { acquireProcessComparisonEvidence } from "../application/process/ProcessComparisonService.js";
import {
  buildCallPathEvidence,
  correlateStaticAndRuntimeEvidence,
  findChangedBehaviorEvidence,
  verifyReconstructionEvidence,
  type InvestigationWorkflowExecution,
} from "../application/investigation/InvestigationWorkflows.js";
import {
  artifactComparisonExecution,
  resolveArtifactComparisonSources,
} from "../application/artifacts/ArtifactComparisonEvidence.js";
import {
  inventoryArtifactPath,
  type ArtifactPathInspectionDependencies,
} from "../application/artifacts/ArtifactPathInspection.js";
import {
  bundleComparisonExecution,
  readBundleComparisonSources,
} from "../application/investigation/BundleComparisonEvidence.js";
import {
  compareApplicationVersionsExecution,
  compareJavaScriptExportShapesExecution,
  inspectionExecution,
  reconstructionObligationLedgerExecution,
  settledExecution,
  sourceToBundleComparisonExecution,
} from "../application/ApplicationToolExecutions.js";
import {
  projectAndroidApplicationEvidence,
  projectHarmonyApplicationEvidence,
} from "../application/InventoryProjectionEvidence.js";
import { projectAppleApplicationEvidence } from "../application/apple/AppleApplicationGraph.js";
import { inspectApiContractEvidence } from "../application/apiContract/ApiContractService.js";
import type { EvidenceWorkflowExecution } from "../application/investigation/EvidenceWorkflowExecution.js";
import { traceApplicationFeatureEvidence } from "../application/javascript/JavaScriptApplicationWorkflowService.js";
import { traceJavaScriptSemanticsEvidence } from "../application/javascript/JavaScriptSemanticTraceService.js";
import { compareStaticAndObservedEndpointsEvidence } from "../application/javascript/StaticObservedEndpointComparisonService.js";
import { inspectEvtxArchiveEvidence } from "../application/evtxArchive/EvtxArchiveService.js";
import { inspectNetTraceEvidence } from "../application/netTrace/NetTraceService.js";
import { inspectNtfsJournalEvidence } from "../application/ntfs/NtfsJournalService.js";
import { inspectCargoManifestEvidence } from "../application/cargoManifest/CargoManifestService.js";
import { inspectPerfDataEvidence } from "../application/perfData/PerfDataService.js";
import { evaluateReconstructionCoverage } from "../application/ReconstructionCoverageService.js";
import { exportEnvironmentBundleTool } from "../application/environment/environmentBundleTool.js";
import { PlaywrightTraceService } from "../application/playwrightTrace/PlaywrightTraceService.js";
import { PlaywrightTraceDecoder } from "../browser/history/playwrightTrace/PlaywrightTraceDecoder.js";
import {
  evidenceBundleExportResult,
  readEvidenceImport,
  writeEvidenceBundle,
} from "../application/EvidenceBundleFiles.js";
import { inspectEvidenceBundle } from "../application/investigation/InspectEvidenceBundle.js";
import { toolContract } from "../contracts/toolContracts.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";
import {
  MCP_TRANSPORT_EVIDENCE_DISCOVERY,
  MCP_TRANSPORT_EVIDENCE_LINKS,
  MCP_TRANSPORT_EVIDENCE_RECORDS,
  MCP_TRANSPORT_EVIDENCE_SUMMARY,
} from "../domain/analysisErrorPresentation.js";
import { isRecord } from "../kernel/isRecord.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { cancelledBy, isAborted } from "../domain/analysisErrorCore.js";
import type { AnalysisViewRequest } from "../domain/analysisView/analysisViewRequest.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import type { ResidualUnknown } from "../domain/residualUnknown.js";
import { err, ok, type Result } from "../domain/result.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import { DeclaredValue } from "./contractToolHandler.js";
import type { OverflowRecovery } from "./ToolResultDelivery.js";
import type { ContractToolBindings } from "./contractToolBindings.js";
import { overwriteExceptOpenTarget } from "../application/binary/openTargetOverwrite.js";

export interface SessionDerivedToolOptions {
  readonly session: BinarySessionPort;
  readonly resources: ArtifactResourceScope;
  readonly createArtifactPathInspection?:
    | (() => Promise<ArtifactPathInspectionDependencies>)
    | undefined;
}

export interface ApplicationWorkflowToolOptions {
  readonly resources: ArtifactResourceScope;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly settings?: AnalysisSettingsReader;
}

const committedUnknown = (
  result: Result<ResidualUnknown, AnalysisError>,
): Result<DeclaredValue, AnalysisError> =>
  result.ok
    ? ok(
        new DeclaredValue(result.value, {
          overflow: {
            kind: "committed",
            next: {
              operation: "export_evidence_bundle",
              guidance:
                "Export this session with export_evidence_bundle to inspect the committed unknown and its mutation Evidence; an individual unknown may be too large for a list_unknowns page.",
            },
            facts: {
              committed_unknown: {
                unknown_id: result.value.unknown_id,
                revision: result.value.revision,
                mutation_evidence_ids: result.value.mutation_evidence_ids,
              },
              evidence_reference: {
                kind: "retained-evidence",
                evidence_id: result.value.mutation_evidence_ids[0]!,
              },
            },
          },
        }),
      )
    : result;

const unknownPageOverflow = (rows: number): OverflowRecovery => ({
  kind: "retained",
  next:
    rows <= 1
      ? {
          operation: "export_evidence_bundle",
          guidance:
            "One unknown does not fit a list_unknowns response on this connection, so a smaller limit cannot help. Export the session with export_evidence_bundle to recover it.",
        }
      : {
          operation: "list_unknowns",
          guidance:
            "Call list_unknowns on this same connection with the same filters and offset, using a smaller limit, then follow next_offset. If a single unknown cannot fit, export the session with export_evidence_bundle to recover it.",
        },
});

const evidenceBundleOverflow = (
  detail: Parameters<typeof inspectEvidenceBundle>[1]["detail"],
): OverflowRecovery => ({
  kind: "retained",
  next: {
    operation: "get_evidence_bundle",
    guidance:
      detail === "summary"
        ? MCP_TRANSPORT_EVIDENCE_SUMMARY
        : detail === "links"
          ? MCP_TRANSPORT_EVIDENCE_LINKS
          : detail === "records"
            ? MCP_TRANSPORT_EVIDENCE_RECORDS
            : MCP_TRANSPORT_EVIDENCE_DISCOVERY,
  },
});

const requestedView = (input: {
  readonly detail?: "complete" | "summary";
  readonly view?: AnalysisViewRequest | undefined;
}): AnalysisViewRequest | undefined =>
  input.view ?? (input.detail === "summary" ? { kind: "summary" } : undefined);

const exportEnvironmentBundleContract = toolContract(
  "export_environment_bundle",
);

const settledResult = (
  result: Result<EvidenceWorkflowExecution, AnalysisError>,
): Result<InvestigationWorkflowExecution, AnalysisError> =>
  result.ok ? ok(settledExecution(result.value)) : result;

export const bindSessionDerivedTools = ({
  session,
  resources,
  createArtifactPathInspection,
}: SessionDerivedToolOptions): ContractToolBindings => ({
  compare_functions: {
    admission: "sdk",
    session,
    derive: (input, evidenceForAnalysis, signal) =>
      compareFunctionEvidenceForRequest(input, evidenceForAnalysis, signal),
  },
  compare_process_captures: {
    admission: "sdk",
    session,
    resources,
    acquire: (input, { evidenceForAnalysis, signal }) =>
      acquireProcessComparisonEvidence(input, evidenceForAnalysis, signal),
  },
  find_changed_behavior: {
    admission: "application",
    session,
    derive: (input, evidenceForAnalysis, signal) =>
      findChangedBehaviorEvidence(input, { evidenceForAnalysis }, signal),
  },
  build_call_path: {
    admission: "application",
    session,
    derive: (input, evidenceForAnalysis, signal) =>
      buildCallPathEvidence(input, { evidenceForAnalysis }, signal),
  },
  correlate_static_and_runtime: {
    admission: "application",
    session,
    derive: (input, evidenceForAnalysis, signal) =>
      correlateStaticAndRuntimeEvidence(input, { evidenceForAnalysis }, signal),
  },
  verify_reconstruction: {
    admission: "sdk",
    session,
    derive: (input, _evidenceForAnalysis, signal) =>
      verifyReconstructionEvidence(input, session, signal),
  },
  cluster_artifacts: {
    admission: "application",
    view: (input) =>
      isRecord(input) && input.detail === "summary"
        ? { kind: "summary" }
        : undefined,
    workflow: async (input, { signal }) => {
      const sources = await resolveArtifactFamilyClusteringSources(
        input,
        session.evidenceForAnalysis.bind(session),
        signal,
      );
      return sources.ok
        ? artifactFamilyClusteringExecution(sources.value, signal)
        : sources;
    },
  },
  compare_artifacts: {
    admission: "application",
    view: (input) =>
      isRecord(input) && input.detail === "summary"
        ? { kind: "summary" }
        : undefined,
    session,
    resources,
    acquire: async (input, { evidenceForAnalysis, signal, resources }) => {
      const sources = await resolveArtifactComparisonSources(
        input,
        evidenceForAnalysis,
        {
          signal,
          resources,
          ...(createArtifactPathInspection === undefined
            ? {}
            : {
                inventoryPath: async (source, sourceSignal) =>
                  inventoryArtifactPath(
                    await createArtifactPathInspection(),
                    source,
                    sourceSignal,
                    resources.forCloseOwners(),
                  ),
              }),
        },
      );
      return sources.ok
        ? ok(() => artifactComparisonExecution(sources.value))
        : sources;
    },
  },
  compare_bundles: {
    admission: "sdk",
    view: (input) =>
      isRecord(input) && input.detail === "summary"
        ? { kind: "summary" }
        : undefined,
    session,
    resources,
    acquire: async (input, { signal, resources }) => {
      const sources = await readBundleComparisonSources(input, {
        signal,
        resources,
      });
      return sources.ok
        ? ok(() => bundleComparisonExecution(sources.value, signal))
        : sources;
    },
  },
});

export const bindManagedWorkflowTools = (
  session: BinarySessionPort,
): ContractToolBindings => ({
  compare_managed_members: {
    admission: "sdk",
    session,
    derive: (input, evidenceForAnalysis, signal) =>
      compareManagedMembersExecution(input, evidenceForAnalysis, { signal }),
  },
  verify_managed_native_boundaries: {
    admission: "sdk",
    session,
    derive: (input, evidenceForAnalysis, signal) =>
      verifyManagedNativeBoundariesExecution(input, evidenceForAnalysis, {
        signal,
      }),
  },
  import_managed_reconstruction: {
    admission: "sdk",
    session,
    derive: (input, evidenceForAnalysis, signal) =>
      importManagedReconstructionExecution(input, evidenceForAnalysis, {
        signal,
      }),
  },
  project_managed_application_graph: {
    admission: "sdk",
    session,
    derive: (input, evidenceForAnalysis, signal) =>
      projectManagedApplicationGraphExecution(input, evidenceForAnalysis, {
        signal,
      }),
  },
});

export const bindApplicationWorkflowTools = (
  { resources, environment, settings }: ApplicationWorkflowToolOptions,
  { evidenceById }: AnalysisViewRetention,
): ContractToolBindings => {
  const playwright = new PlaywrightTraceService(
    new PlaywrightTraceDecoder(resources, environment ?? process.env, settings),
  );
  return {
    trace_application_feature: {
      admission: "sdk",
      view: ({ view }) => view,
      workflow: async ({ view: _selected, ...input }, { signal }) =>
        settledResult(
          traceApplicationFeatureEvidence(input, evidenceById, { signal }),
        ),
    },
    trace_javascript_semantics: {
      admission: "sdk",
      workflow: async (input, { signal }) =>
        settledResult(
          traceJavaScriptSemanticsEvidence(input, evidenceById, { signal }),
        ),
    },
    compare_application_versions: {
      admission: "sdk",
      workflow: async (input, { signal }) =>
        compareApplicationVersionsExecution(input, evidenceById, { signal }),
    },
    compare_static_and_observed_endpoints: {
      admission: "sdk",
      view: requestedView,
      workflow: async (input, { signal }) =>
        settledResult(
          await compareStaticAndObservedEndpointsEvidence(input, evidenceById, {
            signal,
          }),
        ),
    },
    inspect_api_contract: {
      admission: "sdk",
      view: requestedView,
      workflow: async (input, { signal }) =>
        inspectionExecution(
          await inspectApiContractEvidence(input, resources, { signal }),
        ),
    },
    inspect_ntfs_journal: {
      admission: "sdk",
      workflow: async (input, { signal }) =>
        inspectionExecution(
          await inspectNtfsJournalEvidence(input, resources, signal),
        ),
    },
    inspect_cargo_manifest: {
      admission: "application",
      workflow: async (input, { signal }) => {
        const inspected = await inspectCargoManifestEvidence(input, resources, {
          signal,
        });
        return inspectionExecution(
          inspected.ok ? ok(inspected.value.evidence) : inspected,
        );
      },
    },
    inspect_perf_data: {
      admission: "sdk",
      workflow: async (input, { signal }) => {
        const inspected = await inspectPerfDataEvidence(input, resources, {
          signal,
        });
        return inspected.ok
          ? inspectionExecution(ok(inspected.value.evidence))
          : inspected;
      },
    },
    inspect_evtx_archive: {
      admission: "application",
      summary: async (input, options) => {
        const inspected = await inspectEvtxArchiveEvidence(
          input,
          resources,
          options,
        );
        return inspected.ok ? ok(inspected.value.evidence) : inspected;
      },
    },
    inspect_nettrace: {
      admission: "application",
      summary: (input, options) =>
        inspectNetTraceEvidence(input, resources, options),
    },
    inspect_playwright_trace: {
      admission: "sdk",
      view: requestedView,
      workflow: async (input, { signal }) =>
        inspectionExecution(await playwright.inspect(input, signal)),
    },
    compare_source_to_bundle: {
      admission: "sdk",
      view: ({ view }) => view,
      workflow: (input, { signal }) =>
        sourceToBundleComparisonExecution(input, evidenceById, resources, {
          signal,
        }),
    },
    compare_javascript_export_shapes: {
      admission: "sdk",
      workflow: async (input, { signal }) =>
        compareJavaScriptExportShapesExecution(input, evidenceById, {
          signal,
        }),
    },
    build_reconstruction_obligation_ledger: {
      admission: "application",
      workflow: async (input) => reconstructionObligationLedgerExecution(input),
    },
    project_android_application_graph: {
      admission: "sdk",
      workflow: async (input, { signal }) =>
        settledResult(
          projectAndroidApplicationEvidence(input, evidenceById, { signal }),
        ),
    },
    project_apple_application_graph: {
      admission: "sdk",
      workflow: async (input, { signal }) =>
        settledResult(
          await projectAppleApplicationEvidence(input, evidenceById, {
            signal,
            resources,
          }),
        ),
    },
    project_harmony_application_graph: {
      admission: "sdk",
      workflow: async (input, { signal }) =>
        settledResult(
          projectHarmonyApplicationEvidence(input, evidenceById, { signal }),
        ),
    },
    evaluate_reconstruction_coverage: {
      admission: "application",
      admitted: true,
      value: async (input) => evaluateReconstructionCoverage(input),
    },
    export_environment_bundle: {
      admission: "application",
      admitted: true,
      value: async (rawInput, { signal }) => {
        const parsed =
          exportEnvironmentBundleContract.inputSchema.safeParse(rawInput);
        return parsed.success
          ? exportEnvironmentBundleTool(parsed.data, evidenceById, {
              signal,
            })
          : err(
              analysisInputErrorFromIssues(
                exportEnvironmentBundleContract.name,
                parsed.error.issues,
                rawInput,
                { cause: parsed.error },
              ),
            );
      },
    },
  };
};

export const bindEnhancedWorkflowTools = ({
  session,
}: {
  readonly session: WorkflowSession | undefined;
}): ContractToolBindings => ({
  trace_native_values: {
    admission: "sdk",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "trace_native_values", input },
        analysis,
        session,
        request,
      ),
  },
  inspect_native_dispatch_metadata: {
    admission: "sdk",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "inspect_native_dispatch_metadata", input },
        analysis,
        session,
        request,
      ),
  },
  get_objc_classes: {
    admission: "sdk",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "get_objc_classes", input },
        analysis,
        session,
        request,
      ),
  },
  get_objc_protocols: {
    admission: "sdk",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "get_objc_protocols", input },
        analysis,
        session,
        request,
      ),
  },
  batch_decompile: {
    admission: "sdk",
    detail: "delivery",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "batch_decompile", input },
        analysis,
        session,
        request,
      ),
  },
  decompile_all: {
    admission: "sdk",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "decompile_all", input },
        analysis,
        session,
        request,
      ),
  },
  get_call_graph: {
    admission: "sdk",
    detail: "delivery",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "get_call_graph", input },
        analysis,
        session,
        request,
      ),
  },
  analyze_swift_types: {
    admission: "sdk",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "analyze_swift_types", input },
        analysis,
        session,
        request,
      ),
  },
  find_xrefs_to_name: {
    admission: "sdk",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "find_xrefs_to_name", input },
        analysis,
        session,
        request,
      ),
  },
  binary_overview: {
    admission: "sdk",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "binary_overview", input },
        analysis,
        session,
        request,
      ),
  },
  inspect_native_api: {
    admission: "sdk",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "inspect_native_api", input },
        analysis,
        session,
        request,
      ),
  },
  inspect_procedure_hardware_instructions: {
    admission: "sdk",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "inspect_procedure_hardware_instructions", input },
        analysis,
        session,
        request,
      ),
  },
  trace_feature: {
    admission: "sdk",
    detail: "delivery",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "trace_feature", input },
        analysis,
        session,
        request,
      ),
  },
  trace_call_path: {
    admission: "sdk",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "trace_call_path", input },
        analysis,
        session,
        request,
      ),
  },
  trace_native_ui_action: {
    admission: "sdk",
    analyze: (input, analysis, request) =>
      executeSessionWorkflowEvidence(
        { name: "trace_native_ui_action", input },
        analysis,
        session,
        request,
      ),
  },
  analyze_function: {
    admission: "sdk",
    detail: "delivery",
    analyze: (input, analysis, request) =>
      executeSessionFunctionAnalysis(input, analysis, session, request),
  },
});

export const bindSessionRecordTools = ({
  session,
  resources,
}: SessionDerivedToolOptions): ContractToolBindings => ({
  export_evidence_bundle: {
    admission: "sdk",
    admitted: true,
    value: async (input, { signal }) => {
      const snapshot = await session.snapshotEvidenceBundle(
        "export_evidence_bundle",
        signal,
      );
      if (!snapshot.ok) return snapshot;
      const bundle = snapshot.value;
      const written = await writeEvidenceBundle(
        bundle,
        input.path,
        overwriteExceptOpenTarget(input.overwrite, session.activeTarget()),
        resources,
        signal,
        "export_evidence_bundle",
        { operation: "export_evidence_bundle" },
      );
      return evidenceBundleExportResult(bundle, written);
    },
  },
  import_evidence_bundle: {
    admission: "sdk",
    admitted: true,
    value: async (input, { signal }) => {
      const loaded = await readEvidenceImport(
        input.path,
        { snapshot: input.snapshot === true, immutable: true },
        signal,
        resources,
      );
      if (!loaded.ok) return loaded;
      await dispatchQueuedInterrupts();
      if (isAborted(signal))
        return err(cancelledBy("import_evidence_bundle", signal));
      const imported = await session.importEvidenceBundle(loaded.value, signal);
      return imported.ok
        ? ok({
            imported: imported.value.recordsAdded,
            unknowns_added: imported.value.unknownsAdded,
            total: imported.value.totalRecords,
          })
        : imported;
    },
  },
  get_evidence_bundle: {
    admission: "sdk",
    admitted: true,
    value: async (input, { signal }) => {
      const inspected = await inspectEvidenceBundle(session, input, signal);
      return inspected.ok
        ? ok(
            new DeclaredValue(inspected.value, {
              overflow: evidenceBundleOverflow(input.detail),
            }),
          )
        : inspected;
    },
  },
  list_unknowns: {
    admission: "sdk",
    admitted: true,
    value: async (input, { signal }) => {
      const page = await session.listUnknownsPageForRequest(
        {
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.severity === undefined ? {} : { severity: input.severity }),
          ...(input.domain === undefined ? {} : { domain: input.domain }),
          offset: input.offset,
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        },
        signal,
      );
      if (!page.ok) return page;
      return ok(
        new DeclaredValue(page.value, {
          overflow: unknownPageOverflow(page.value.items.length),
        }),
      );
    },
  },
  record_unknown: {
    admission: "sdk",
    admitted: true,
    value: async (input) => committedUnknown(session.recordUnknown(input)),
  },
  update_unknown: {
    admission: "sdk",
    admitted: true,
    value: async (input) => committedUnknown(session.updateUnknown(input)),
  },
  verify_unknown_resolution: {
    admission: "sdk",
    admitted: true,
    value: async (input) => session.verifyUnknownResolution(input.unknown_id),
  },
});
