import {
  projectTizenPackageView,
  projectWebosPackageView,
} from "./tvPackageView.js";
import { projectNativeByteReadView } from "./nativeByteReadView.js";
import { projectArtifactFamilyClusteringView } from "./artifactFamilyClusteringView.js";
import { projectEvtxArchiveView } from "./evtxArchiveView.js";
import { projectWebSourceLocationView } from "./webSourceLocationView.js";
import { projectNativeProcedureReferencesView } from "./nativeProcedureReferencesView.js";
import { projectPlaywrightTraceView } from "./playwrightTraceView.js";
import { projectWebPageView } from "./webPageView.js";
import { projectWebExecutionView } from "./webExecutionView.js";
import { projectApktoolResourcesView } from "./apktoolResourcesView.js";
import { projectAndroidReferencesView } from "./androidReferencesView.js";
import { projectArtifactExtractionView } from "./artifactExtractionView.js";
import { projectApiContractView } from "./apiContractView.js";
import {
  NATIVE_INVENTORY_OPERATIONS,
  NATIVE_OBSERVATION_OPERATIONS,
} from "../native/nativeOperations.js";
import {
  eachOf,
  isRetainedViewOperation,
  RETAINED_VIEW_OPERATIONS,
  type RetainedViewOperationName,
  type RetainedViewParentEvidence,
} from "./retainedViewOperations.js";
import { projectNativeObservationView } from "./nativeObservationView.js";
import { projectRecordedArrayView } from "./recordedArrayView.js";
import { projectEvidenceJsonView } from "./evidenceJsonView.js";
import { projectNativeInstructionReferencesView } from "./nativeInstructionReferencesView.js";
import { projectNativeValueTraceView } from "./nativeValueTraceView.js";
import { projectDevicetreeView } from "./devicetreeView.js";
import { projectEspNvsView } from "./espNvsView.js";
import { projectFirmwareMmioView } from "./firmwareMmioView.js";
import { projectFirmwareVectorTableView } from "./firmwareVectorTableView.js";
import { projectLabviewArtifactView } from "./labviewArtifactView.js";
import { projectUefiExtractionView } from "./uefiExtractionView.js";
import { projectUefiFirmwareView } from "./uefiFirmwareView.js";
import { projectApkSignatureView } from "./apkSignatureView.js";
import { byteEntropySchema } from "../native/byteEntropy.js";
import { fileStringsSchema } from "../native/fileStrings.js";
import { projectFileStringsView } from "./fileStringsView.js";
import { projectErlangBeamView } from "./erlangBeamView.js";
import { projectPythonPycView } from "./pythonPycView.js";
import { projectDebPackageView } from "./debPackageView.js";
import { projectSqliteDatabaseView } from "./sqliteDatabaseView.js";
import { projectNugetNupkgView } from "./nugetNupkgView.js";
import { projectVsixPackageView } from "./vsixPackageView.js";
import { projectBamlDocumentView } from "./bamlDocumentView.js";
import { projectUniffiLibraryView } from "./uniffiLibraryView.js";
import { projectProtobufDescriptorsView } from "./protobufDescriptorsView.js";
import { projectManagedFeatureInventoryView } from "./managedFeatureInventoryView.js";
import { projectOciImageLayoutView } from "./ociImageLayoutView.js";
import { projectNativeExportsView } from "./nativeExportsView.js";
import { projectPeImportsView } from "./peImportsView.js";
import { projectPeResourcesView } from "./peResourcesView.js";
import { projectElfDependenciesView } from "./elfDependenciesView.js";
import { projectByteEntropyView } from "./byteEntropyView.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { projectJavaScriptRoutesView } from "./javascriptRoutesView.js";
import { projectWebBundleView } from "./webBundleView.js";
import { projectSourceToBundleView } from "./sourceToBundleView.js";
import { projectEndpointComparisonView } from "./endpointComparisonView.js";
import { projectFeatureTraceView } from "./featureTraceView.js";
import { projectNativeFeatureTraceView } from "./nativeFeatureTraceView.js";
import { projectBatchDecompileView } from "./batchDecompileView.js";
import { projectGpuCodeObjectsView } from "./gpuCodeObjectsView.js";
import { projectModelArtifactView } from "./modelArtifactView.js";
import { projectCommandObservationView } from "./commandObservationView.js";
import { projectFridaSessionStatusView } from "./fridaSessionStatusView.js";
import { projectGoBinaryView } from "./goBinaryView.js";
import { projectRustBinaryView } from "./rustBinaryView.js";
import { projectCycloneDxView } from "./cyclonedxView.js";
import { projectNativeFunctionMatchingView } from "./nativeFunctionMatchingView.js";
import { projectNativeInventoryView } from "./nativeInventoryView.js";
import { ANALYSIS_EVIDENCE_PREDICATE } from "../evidence.js";
import { NATIVE_FUNCTION_MATCHING_PREDICATE } from "../native/functionMatching.js";
import { z } from "zod";
import { projectBrowserScenarioView } from "./browserScenarioView.js";
import { projectNativeLoadImageView } from "./nativeLoadImageView.js";
import { projectDesktopApplicationView } from "./desktopApplicationView.js";

import { AnalysisInputError } from "../analysisErrorCore.js";
import {
  INSPECT_ANALYSIS_VIEW_OPERATION,
  analysisViewInputError,
} from "./analysisViewErrors.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import { prefixedDigestSchema } from "../digests.js";
import { err, ok, type Result } from "../result.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { safeParseOwnedBinaryLayout } from "../native/binaryLayout.js";
import { functionDossierSchema } from "../native/functionDossier.js";
import {
  parseOwnedJavaScriptApplicationAnalysisSteps,
  type JavaScriptApplicationAnalysisResult,
} from "../javascript/javascriptApplicationAnalysis.js";
import { projectBinaryLayoutView } from "./binaryLayoutView.js";
import { projectJavaScriptApplicationView } from "./javascriptApplicationView.js";
import {
  createApiSurfaceAccumulator,
  projectWebNetworkApiSurfaceView,
} from "./webNetworkApiSurfaceView.js";
import { projectProcedurePseudocodeView } from "./procedurePseudocodeView.js";
import { projectNativeFunctionView } from "./nativeFunctionView.js";
import { projectEvmInterfaceView } from "./evmInterfaceView.js";
import { projectArtifactInventoryView } from "./artifactInventoryView.js";
import { projectManagedArtifactView } from "./managedArtifactView.js";
import { projectManagedMemberView } from "./managedMemberView.js";
import { projectWasmArtifactView } from "./wasmArtifactView.js";
import { projectMachoView } from "./machoView.js";
import { projectInterfaceBuilderView } from "./interfaceBuilderView.js";
import { projectWebNetworkCaptureView } from "./webNetworkCaptureView.js";
import type { WebNetworkApiSurfaceAccumulator } from "./WebNetworkApiSurfaceAccumulator.js";
import type { EnvironmentManifestAccumulator } from "./EnvironmentManifestAccumulator.js";
import type { EnvironmentStateAccumulator } from "./EnvironmentStateAccumulator.js";
import { admitAnalysisViewData } from "./analysisViewDataAdmission.js";
import {
  createEnvironmentManifestAccumulator,
  projectEnvironmentManifestView,
} from "./environmentManifestView.js";
import {
  createEnvironmentStateAccumulator,
  projectEnvironmentStateView,
} from "./environmentStateView.js";
import { projectEnvironmentCoverageView } from "./environmentCoverageView.js";
import { projectPcapCaptureView } from "./pcapCaptureView.js";
import { projectAndroidPackageView } from "./androidPackageView.js";
import { projectAndroidSymbolSummary } from "./androidSymbolView.js";
import { projectAndroidClassView } from "./androidClassView.js";
import { projectAndroidJniView } from "./androidJniView.js";
import { projectDartAotView } from "./dartAotView.js";
import { projectIl2cppMetadataView } from "./il2cppMetadataView.js";

import type { AnalysisViewParent } from "./analysisViewParent.js";
import type { AnalysisViewRequest } from "./analysisViewRequest.js";
import {
  analysisViewResultSchema,
  type AnalysisViewResult,
  type UnsignedAnalysisView,
} from "./analysisViewResult.js";

/** Attach the content digest that must change when projected bytes change. */
export const sealAnalysisView = (
  projection: UnsignedAnalysisView,
): AnalysisViewResult =>
  analysisViewResultSchema.parse({
    ...projection,
    view_digest: digestCanonicalValue(projection, "Analysis view"),
  });

const parentEvidenceIdSchema = prefixedDigestSchema("ev");

const safeParseJavaScriptParent = (
  input: unknown,
): z.ZodSafeParseResult<JavaScriptApplicationAnalysisResult> => {
  try {
    // The format owner authenticates imported results completely before reuse;
    // mutable or merely frozen inputs still receive canonical validation.
    const steps = parseOwnedJavaScriptApplicationAnalysisSteps(input);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return { success: true, data: step.value };
  } catch (cause: unknown) {
    if (!(cause instanceof z.ZodError)) throw cause;
    return {
      success: false,
      error: cause as z.ZodError<JavaScriptApplicationAnalysisResult>,
    };
  }
};

/**
 * Every parent reads as an exact Evidence JSON page, so a parent without a
 * projector for the requested view refuses the view kind, not the record.
 */
const unsupportedParent = (
  parent: AnalysisViewParent,
  view: AnalysisViewRequest,
): AnalysisInputError =>
  new AnalysisInputError(
    INSPECT_ANALYSIS_VIEW_OPERATION,
    {
      conformsToInputContract: true,
      userMessage: `Parent Evidence operation ${JSON.stringify(parent.operation)} does not support the ${JSON.stringify(view.kind)} analysis view.`,
      remediationAction:
        'To read this record, retry with view {"kind": "evidence-json"} and follow coverage.next_offset; the pages joined in offset order are the complete record. For a view record, use its normalized_result.parent_evidence_id.',
    },
    [{ path: ["view", "kind"], reason: "invalid_value" }],
  );

/** Named source owners for views that need no extra decoder or accumulator. */
type RetainedViewProjector = (
  parent: AnalysisViewParent,
  view: AnalysisViewRequest,
) => Result<UnsignedAnalysisView, AnalysisError>;

const parsed = <Value>(
  parser: Parameters<typeof createAnalysisViewResultReader<Value>>[0],
  project: (
    parent: AnalysisViewParent,
    value: Value,
    view: AnalysisViewRequest,
  ) => ReturnType<RetainedViewProjector>,
): RetainedViewProjector => {
  const read = createAnalysisViewResultReader(parser);
  return (parent, view) => {
    const result = read(parent);
    return result.ok ? project(parent, result.value, view) : result;
  };
};

/**
 * One projector for each operation in RETAINED_VIEW_OPERATIONS: a missing or
 * unregistered operation fails typecheck.
 */
const retainedViewProjectors: {
  readonly [Operation in RetainedViewOperationName]: RetainedViewProjector;
} = {
  inspect_byte_entropy: parsed(byteEntropySchema, projectByteEntropyView),
  inspect_file_strings: parsed(fileStringsSchema, projectFileStringsView),
  inspect_binary_layout: parsed(
    { safeParse: safeParseOwnedBinaryLayout },
    projectBinaryLayoutView,
  ),
  analyze_javascript_application: parsed(
    { safeParse: safeParseJavaScriptParent },
    projectJavaScriptApplicationView,
  ),
  analyze_function: parsed(functionDossierSchema, projectNativeFunctionView),
  inspect_web_network_capture: projectWebNetworkCaptureView,
  inspect_pcap_capture: projectPcapCaptureView,
  inspect_evtx_archive: projectEvtxArchiveView,
  procedure_pseudo_code: projectProcedurePseudocodeView,
  read_bytes: projectNativeByteReadView,
  inspect_native_instruction: projectNativeInstructionReferencesView,
  trace_feature: projectNativeFeatureTraceView,
  ...eachOf(NATIVE_OBSERVATION_OPERATIONS, projectNativeObservationView),
  procedure_references: projectNativeProcedureReferencesView,
  trace_native_values: projectNativeValueTraceView,
  inspect_erlang_beam: projectErlangBeamView,
  inspect_devicetree: projectDevicetreeView,
  inspect_esp_nvs: projectEspNvsView,
  inspect_firmware_mmio: projectFirmwareMmioView,
  inspect_firmware_vector_table: projectFirmwareVectorTableView,
  inspect_labview_artifact: projectLabviewArtifactView,
  inspect_uefi_firmware: projectUefiFirmwareView,
  extract_uefi_firmware: projectUefiExtractionView,
  inspect_native_exports: projectNativeExportsView,
  inspect_pe_imports: projectPeImportsView,
  inspect_pe_resources: projectPeResourcesView,
  inspect_elf_dependencies: projectElfDependenciesView,
  inspect_native_load_image: projectNativeLoadImageView,
  inspect_python_pyc: projectPythonPycView,
  inspect_deb_package: projectDebPackageView,
  inspect_sqlite_database: projectSqliteDatabaseView,
  inspect_nuget_nupkg: projectNugetNupkgView,
  inspect_vsix_package: projectVsixPackageView,
  inspect_baml: projectBamlDocumentView,
  inspect_uniffi_library: projectUniffiLibraryView,
  recover_protobuf_descriptors: projectProtobufDescriptorsView,
  inventory_managed_features: projectManagedFeatureInventoryView,
  inspect_oci_image_layout: projectOciImageLayoutView,
  frida_session_status: projectFridaSessionStatusView,
  gdb_console: projectCommandObservationView,
  inspect_with_objdump: projectCommandObservationView,
  inspect_go_binary: projectGoBinaryView,
  inspect_rust_binary: projectRustBinaryView,
  ...eachOf(NATIVE_INVENTORY_OPERATIONS, projectNativeInventoryView),
  inspect_desktop_application: projectDesktopApplicationView,
  inspect_wasm_artifact: projectWasmArtifactView,
  inspect_macho: projectMachoView,
  decode_interface_builder: projectInterfaceBuilderView,
  inspect_evm_interface: projectEvmInterfaceView,
  inspect_managed_artifact: projectManagedArtifactView,
  inspect_managed_members: projectManagedMemberView,
  inspect_android_package: projectAndroidPackageView,
  inspect_android_class: projectAndroidClassView,
  inspect_android_method: projectAndroidSymbolSummary,
  inspect_android_jni_bindings: projectAndroidJniView,
  capture_browser_scenario: projectBrowserScenarioView,
  inspect_dart_aot: projectDartAotView,
  inspect_il2cpp_metadata: projectIl2cppMetadataView,
  inspect_apk_signature: projectApkSignatureView,
  inspect_model_artifact: projectModelArtifactView,
  inspect_gpu_code_objects: projectGpuCodeObjectsView,
  match_native_functions: projectNativeFunctionMatchingView,
  cluster_artifacts: projectArtifactFamilyClusteringView,
  compare_source_to_bundle: projectSourceToBundleView,
  inspect_api_contract: projectApiContractView,
  inspect_playwright_trace: projectPlaywrightTraceView,
  compare_static_and_observed_endpoints: projectEndpointComparisonView,
  trace_application_feature: projectFeatureTraceView,
  batch_decompile: projectBatchDecompileView,
  inspect_artifact: projectArtifactInventoryView,
  inventory_artifact: projectArtifactInventoryView,
  analyze_web_bundle: projectWebBundleView,
  inspect_web_page: projectWebPageView,
  observe_web_execution: projectWebExecutionView,
  decode_android_resources: projectApktoolResourcesView,
  trace_android_references: projectAndroidReferencesView,
  extract_artifact: projectArtifactExtractionView,
  trace_web_source_location: projectWebSourceLocationView,
  inspect_tizen_package: projectTizenPackageView,
  inspect_webos_package: projectWebosPackageView,
};

const parentEvidencePredicates = {
  analysis: ANALYSIS_EVIDENCE_PREDICATE,
  "function-matching": NATIVE_FUNCTION_MATCHING_PREDICATE,
  any: undefined,
} as const satisfies Record<RetainedViewParentEvidence, string | undefined>;

/** Budgets retained across source admission and the selected grouping projection. */
export interface AnalysisViewAccumulators {
  readonly apiSurface?: WebNetworkApiSurfaceAccumulator | undefined;
  readonly manifest?: EnvironmentManifestAccumulator | undefined;
  readonly state?: EnvironmentStateAccumulator | undefined;
}

/** Prepare one view's source admission and projection under the same owned budget. */
export const prepareAnalysisViewProjection = (
  view: AnalysisViewRequest,
): {
  admitInlineEvidence(value: unknown): Result<void, AnalysisError>;
  /**
   * `evidenceJsonPageBytes` bounds an evidence-json page whose `limit` is
   * omitted, in escaped UTF-8 bytes of its text; other views ignore it.
   */
  project(
    parent: AnalysisViewParent,
    evidenceJsonPageBytes: number,
  ): Result<AnalysisViewResult, AnalysisError>;
} => {
  const accumulators: AnalysisViewAccumulators = {
    apiSurface:
      view.kind === "api-surface"
        ? createApiSurfaceAccumulator(view)
        : undefined,
    manifest:
      view.kind === "environment-manifest"
        ? createEnvironmentManifestAccumulator(view)
        : undefined,
    state:
      view.kind === "environment-state" || view.kind === "environment-coverage"
        ? createEnvironmentStateAccumulator(view)
        : undefined,
  };
  const accumulator =
    accumulators.apiSurface ?? accumulators.manifest ?? accumulators.state;
  return {
    admitInlineEvidence: (value) =>
      accumulator === undefined
        ? admitAnalysisViewData(value, true)
        : accumulator.admitInlineEvidence(value),
    project: (parent, evidenceJsonPageBytes) =>
      projectAnalysisView(parent, view, accumulators, evidenceJsonPageBytes),
  };
};

/** Project one selected view from authenticated parent analysis Evidence. */
export const projectAnalysisView = (
  parent: AnalysisViewParent,
  view: AnalysisViewRequest,
  accumulators: AnalysisViewAccumulators = {},
  /**
   * Text bytes of an evidence-json page with `limit` omitted. The delivering
   * application sizes it to the agent result budget beside the page's view
   * Evidence; without it, a page holds one character.
   */
  evidenceJsonPageBytes = 1,
): Result<AnalysisViewResult, AnalysisError> => {
  if (!parentEvidenceIdSchema.safeParse(parent.evidenceId).success)
    return err(
      analysisViewInputError([
        {
          path: ["source"],
          reason: "invalid_format",
          message: "Parent Evidence ID is not a digest-backed identifier.",
        },
      ]),
    );
  const expectedPredicate = isRetainedViewOperation(parent.operation)
    ? parentEvidencePredicates[
        RETAINED_VIEW_OPERATIONS[parent.operation].parentEvidence
      ]
    : undefined;
  if (
    expectedPredicate !== undefined &&
    parent.predicateType !== expectedPredicate
  )
    return err(
      analysisViewInputError([
        {
          path: ["source", "predicate_type"],
          reason: "invalid_value",
          expected: expectedPredicate,
          message: `${parent.operation} requires ${expectedPredicate} Evidence; received ${parent.predicateType}.`,
        },
      ]),
    );
  const projected = projectSelectedAnalysisView(
    parent,
    view,
    accumulators,
    evidenceJsonPageBytes,
  );
  return projected.ok ? ok(sealAnalysisView(projected.value)) : projected;
};

const projectSelectedAnalysisView = (
  parent: AnalysisViewParent,
  view: AnalysisViewRequest,
  accumulators: AnalysisViewAccumulators,
  evidenceJsonPageBytes: number,
): Result<UnsignedAnalysisView, AnalysisError> => {
  if (view.kind === "cyclonedx") return projectCycloneDxView(parent, view);
  if (view.kind === "recorded-array")
    return projectRecordedArrayView(parent, view);
  if (view.kind === "evidence-json")
    return projectEvidenceJsonView(parent, view, evidenceJsonPageBytes);
  if (view.kind === "javascript-routes")
    return projectJavaScriptRoutesView(parent, view);
  if (view.kind === "web-bundle") return projectWebBundleView(parent, view);
  if (view.kind === "api-surface")
    return projectWebNetworkApiSurfaceView(
      parent,
      view,
      accumulators.apiSurface,
    );
  if (view.kind === "environment-manifest")
    return projectEnvironmentManifestView(parent, view, accumulators.manifest);
  if (view.kind === "environment-coverage")
    return projectEnvironmentCoverageView(parent, view, accumulators.state);
  if (view.kind === "environment-state")
    return projectEnvironmentStateView(parent, view, accumulators.state);
  return isRetainedViewOperation(parent.operation)
    ? retainedViewProjectors[parent.operation](parent, view)
    : err(unsupportedParent(parent, view));
};
