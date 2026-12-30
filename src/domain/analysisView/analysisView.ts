import { projectNativeByteReadView } from "./nativeByteReadView.js";
import {
  prepareArtifactComparisonProjector,
  projectArtifactComparisonView,
} from "./artifactComparisonView.js";
import {
  projectBundleComparisonView,
  projectBundleComparisonViewSteps,
} from "./bundleComparisonView.js";
import { projectArtifactFamilyClusteringView } from "./artifactFamilyClusteringView.js";
import { projectEvtxArchiveView } from "./evtxArchiveView.js";
import { projectNetTraceView } from "./netTraceView.js";
import { projectWebSourceLocationView } from "./webSourceLocationView.js";
import { projectNativeProcedureReferencesView } from "./nativeProcedureReferencesView.js";
import { projectPlaywrightTraceView } from "./playwrightTraceView.js";
import { projectWebPageView } from "./webPageView.js";
import { projectWebExecutionView } from "./webExecutionView.js";
import { projectJvmSourceView } from "./jvmSourceView.js";
import { projectApktoolResourcesView } from "./apktoolResourcesView.js";
import { projectAndroidReferencesView } from "./androidReferencesView.js";
import {
  EXTRACT_ARTIFACT_OPERATION,
  projectArtifactExtractionView,
  projectArtifactExtractionViewSteps,
} from "./artifactExtractionView.js";
import { projectApiContractView } from "./apiContractView.js";
import {
  NATIVE_INVENTORY_OPERATIONS,
  NATIVE_OBSERVATION_OPERATIONS,
} from "../native/nativeOperations.js";
import {
  eachOf,
  isRetainedViewOperation,
  type RetainedViewOperationName,
} from "./retainedViewOperations.js";
import { projectNativeObservationView } from "./nativeObservationView.js";
import { projectRecordedArrayView } from "./recordedArrayView.js";
import { projectEvidenceJsonView } from "./evidenceJsonView.js";
import { projectNativeInstructionReferencesView } from "./nativeInstructionReferencesView.js";
import { projectNativeValueTraceView } from "./nativeValueTraceView.js";
import {
  projectDevicetreeSummarySteps,
  projectDevicetreeView,
} from "./devicetreeView.js";
import { projectEspNvsView } from "./espNvsView.js";
import { projectFirmwareMmioView } from "./firmwareMmioView.js";
import { projectFirmwareVectorTableView } from "./firmwareVectorTableView.js";
import {
  prepareLabviewSectionProjector,
  projectLabviewArtifactView,
} from "./labviewArtifactView.js";
import { projectUefiExtractionView } from "./uefiExtractionView.js";
import { projectUefiFirmwareView } from "./uefiFirmwareView.js";
import { projectApkSignatureView } from "./apkSignatureView.js";
import { byteEntropySchema } from "../native/byteEntropy.js";
import {
  projectFileStringsView,
  projectFileStringsViewSteps,
} from "./fileStringsView.js";
import { projectErlangBeamView } from "./erlangBeamView.js";
import { projectPythonPycView } from "./pythonPycView.js";
import {
  projectDebPackageView,
  projectDebPackageViewSteps,
} from "./debPackageView.js";
import { projectSqliteDatabaseView } from "./sqliteDatabaseView.js";
import { projectNugetNupkgView } from "./nugetNupkgView.js";
import { projectSquirrelPackageView } from "./squirrelPackageView.js";
import {
  projectPythonWheelView,
  projectPythonWheelViewSteps,
} from "./pythonWheelView.js";
import {
  projectVsixPackageView,
  projectVsixPackageViewSteps,
} from "./vsixPackageView.js";
import {
  projectBamlDocumentView,
  projectBamlDocumentViewSteps,
} from "./bamlDocumentView.js";
import {
  projectUniffiLibrarySummarySteps,
  projectUniffiLibraryView,
} from "./uniffiLibraryView.js";
import { projectProtobufDescriptorsView } from "./protobufDescriptorsView.js";
import {
  projectManagedFeatureInventoryView,
  projectManagedFeatureInventoryViewSteps,
} from "./managedFeatureInventoryView.js";
import {
  projectOciImageLayoutView,
  projectOciImageLayoutViewSteps,
} from "./ociImageLayoutView.js";
import { projectNativeExportsView } from "./nativeExportsView.js";
import {
  projectPeImportsView,
  projectPeImportsViewSteps,
} from "./peImportsView.js";
import {
  projectPeResourcesView,
  projectPeResourcesViewSteps,
} from "./peResourcesView.js";
import { projectElfDependenciesView } from "./elfDependenciesView.js";
import { projectByteEntropyView } from "./byteEntropyView.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { projectJavaScriptRoutesView } from "./javascriptRoutesView.js";
import { projectWebBundleView } from "./webBundleView.js";
import {
  projectSourceToBundleView,
  projectSourceToBundleViewSteps,
} from "./sourceToBundleView.js";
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
import { z } from "zod";
import { projectBrowserScenarioView } from "./browserScenarioView.js";
import { projectNativeUiScenarioView } from "./nativeUiScenarioView.js";
import { projectNativeLoadImageView } from "./nativeLoadImageView.js";
import {
  projectDesktopApplicationView,
  projectDesktopApplicationViewSteps,
} from "./desktopApplicationView.js";

import { AnalysisInputError } from "../analysisErrorCore.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "./analysisViewErrors.js";
import { err, ok, type Result } from "../result.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { safeParseOwnedBinaryLayout } from "../native/binaryLayout.js";
import { functionDossierSchema } from "../native/functionDossier.js";
import {
  parseOwnedJavaScriptApplicationAnalysisSteps,
  type JavaScriptApplicationAnalysisResult,
} from "../javascript/javascriptApplicationAnalysis.js";
import {
  projectBinaryLayoutView,
  projectBinaryLayoutViewSteps,
} from "./binaryLayoutView.js";
import {
  projectJavaScriptApplicationView,
  projectJavaScriptApplicationViewSteps,
} from "./javascriptApplicationView.js";
import {
  createApiSurfaceAccumulator,
  projectWebNetworkApiSurfaceView,
} from "./webNetworkApiSurfaceView.js";
import { projectProcedurePseudocodeView } from "./procedurePseudocodeView.js";
import { projectNativeFunctionView } from "./nativeFunctionView.js";
import { projectEvmInterfaceView } from "./evmInterfaceView.js";
import { projectArtifactInventoryView } from "./artifactInventoryView.js";
import { projectManagedArtifactView } from "./managedArtifactView.js";
import {
  prepareManagedMemberProjector,
  projectManagedMemberView,
} from "./managedMemberView.js";
import { projectWasmArtifactView } from "./wasmArtifactView.js";
import { projectMachoView } from "./machoView.js";
import { projectInterfaceBuilderView } from "./interfaceBuilderView.js";
import { projectWebNetworkCaptureView } from "./webNetworkCaptureView.js";
import type { WebNetworkApiSurfaceAccumulator } from "./WebNetworkApiSurfaceAccumulator.js";
import type { EnvironmentManifestAccumulator } from "./EnvironmentManifestAccumulator.js";
import type { EnvironmentStateAccumulator } from "./EnvironmentStateAccumulator.js";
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
import {
  projectAndroidPackageSummarySteps,
  projectAndroidPackageView,
} from "./androidPackageView.js";
import { projectAndroidSymbolSummary } from "./androidSymbolView.js";
import { projectAndroidClassView } from "./androidClassView.js";
import { projectAndroidJniView } from "./androidJniView.js";
import { projectDartAotView } from "./dartAotView.js";
import {
  prepareIl2cppMetadataProjector,
  projectIl2cppMetadataView,
} from "./il2cppMetadataView.js";

import type { AnalysisViewParent } from "./analysisViewParent.js";
import type { AnalysisViewRequest } from "./analysisViewRequest.js";
import {
  analysisViewResultSchema,
  type AnalysisViewResult,
  type UnsignedAnalysisView,
} from "./analysisViewResult.js";

import {
  createAnalysisViewProjection,
  sealViewWith,
  type AnalysisViewProjection,
} from "./analysisViewProjection.js";

export const sealAnalysisView = sealViewWith(analysisViewResultSchema);

const safeParseJavaScriptParent = (
  input: unknown,
): z.ZodSafeParseResult<JavaScriptApplicationAnalysisResult> => {
  try {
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

const readJavaScriptParent = createAnalysisViewResultReader({
  safeParse: safeParseJavaScriptParent,
});

export function* prepareJavaScriptApplicationProjector(
  parent: AnalysisViewParent,
  view: Extract<
    AnalysisViewRequest,
    {
      readonly kind:
        | "summary"
        | "item"
        | "page"
        | "javascript"
        | "javascript-facts"
        | "javascript-fact-groups";
    }
  >,
): Generator<void, AnalysisViewProjection["project"] | undefined> {
  if (parent.operation !== "analyze_javascript_application") return undefined;
  const analysis = readJavaScriptParent(parent);
  if (!analysis.ok) return () => analysis;
  const result = yield* projectJavaScriptApplicationViewSteps(
    parent,
    analysis.value,
    view,
    true,
  );
  return () => result;
}

export function* prepareReportArrayProjector(
  parent: AnalysisViewParent,
  view: Extract<
    AnalysisViewRequest,
    {
      readonly kind:
        | "il2cpp-metadata"
        | "artifact-comparison"
        | "artifact-extraction"
        | "bundle-comparison"
        | "file-strings"
        | "managed-members"
        | "labview-artifact"
        | "source-to-bundle"
        | "summary";
    }
  >,
): Generator<void, AnalysisViewProjection["project"] | undefined> {
  if (
    view.kind === "summary" &&
    parent.operation === "inspect_android_package"
  ) {
    const result = yield* projectAndroidPackageSummarySteps(parent, view);
    return () => result;
  }
  if (view.kind === "summary" && parent.operation === "inspect_pe_imports") {
    const result = yield* projectPeImportsViewSteps(parent, view);
    return () => result;
  }
  if (view.kind === "summary" && parent.operation === "inspect_pe_resources") {
    const result = yield* projectPeResourcesViewSteps(parent, view);
    return () => result;
  }
  if (view.kind === "summary" && parent.operation === "inspect_vsix_package") {
    const result = yield* projectVsixPackageViewSteps(parent, view);
    return () => result;
  }
  if (view.kind === "summary" && parent.operation === "inspect_evtx_archive") {
    const result = yield* projectEvtxArchiveView.steps(parent, view);
    return () => result;
  }
  if (view.kind === "summary" && parent.operation === "inspect_devicetree") {
    const result = yield* projectDevicetreeSummarySteps(parent, view);
    return () => result;
  }
  if (view.kind === "summary" && parent.operation === "inspect_python_wheel") {
    const result = yield* projectPythonWheelViewSteps(parent, view);
    return () => result;
  }
  if (view.kind === "summary" && parent.operation === "inspect_nettrace") {
    const result = yield* projectNetTraceView.steps(parent, view);
    return () => result;
  }
  if (
    parent.operation === "compare_bundles" &&
    (view.kind === "bundle-comparison" || view.kind === "summary")
  ) {
    const result = yield* projectBundleComparisonViewSteps(parent, view);
    return () => result;
  }
  if (
    view.kind === "summary" &&
    parent.operation === "inspect_oci_image_layout"
  ) {
    const result = yield* projectOciImageLayoutViewSteps(parent, view);
    return () => result;
  }
  if (view.kind === "summary" && parent.operation === "inspect_nuget_nupkg") {
    const result = yield* projectNugetNupkgView.steps(parent, view);
    return () => result;
  }
  if (
    view.kind === "summary" &&
    parent.operation === "inspect_squirrel_package"
  ) {
    const result = yield* projectSquirrelPackageView.steps(parent, view);
    return () => result;
  }
  if (view.kind === "summary" && parent.operation === "inspect_deb_package") {
    const result = yield* projectDebPackageViewSteps(parent, view);
    return () => result;
  }
  if (
    view.kind === "il2cpp-metadata" ||
    (view.kind === "summary" && parent.operation === "inspect_il2cpp_metadata")
  )
    return yield* prepareIl2cppMetadataProjector(parent, view);
  if (
    view.kind === "summary" &&
    parent.operation === "inventory_managed_features"
  ) {
    const result = yield* projectManagedFeatureInventoryViewSteps(parent, view);
    return () => result;
  }
  if (view.kind === "summary" && parent.operation === "inspect_baml") {
    const result = yield* projectBamlDocumentViewSteps(parent, view);
    return () => result;
  }
  if (
    view.kind === "summary" &&
    parent.operation === "inspect_uniffi_library"
  ) {
    const result = yield* projectUniffiLibrarySummarySteps(parent, view);
    return () => result;
  }
  if (
    view.kind === "summary" &&
    parent.operation === "inspect_sqlite_database"
  ) {
    const result = yield* projectSqliteDatabaseView.steps(parent, view);
    return () => result;
  }
  if (
    view.kind === "summary" &&
    parent.operation === "recover_protobuf_descriptors"
  ) {
    const result = yield* projectProtobufDescriptorsView.steps(parent, view);
    return () => result;
  }
  switch (view.kind) {
    case "artifact-comparison":
      return yield* prepareArtifactComparisonProjector(parent, view);
    case "artifact-extraction": {
      if (parent.operation !== EXTRACT_ARTIFACT_OPERATION) return undefined;
      const result = yield* projectArtifactExtractionViewSteps(parent, view);
      return () => result;
    }
    case "bundle-comparison":
      return undefined;
    case "file-strings": {
      if (parent.operation !== "inspect_file_strings") return undefined;
      const result = yield* projectFileStringsViewSteps(parent, view);
      return () => result;
    }
    case "managed-members":
      if (parent.operation !== "inspect_managed_members") return undefined;
      return yield* prepareManagedMemberProjector(parent, view);
    case "labview-artifact":
      return yield* prepareLabviewSectionProjector(parent, view);
    case "source-to-bundle":
    case "summary": {
      if (
        view.kind === "summary" &&
        parent.operation === "inspect_desktop_application"
      ) {
        const result = yield* projectDesktopApplicationViewSteps(parent, view);
        return () => result;
      }
      if (
        view.kind === "summary" &&
        parent.operation === EXTRACT_ARTIFACT_OPERATION
      ) {
        const result = yield* projectArtifactExtractionViewSteps(parent, view);
        return () => result;
      }
      if (parent.operation !== "compare_source_to_bundle") return undefined;
      const result = yield* projectSourceToBundleViewSteps(parent, view);
      return () => result;
    }
  }
}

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
        'Retry with view {"kind": "evidence-json"}. For a retained-evidence source, set top-level "retain_page": false on every request to read without storing page copies. Follow coverage.next_offset and join the pages in offset order for the complete record. For a view record, use its normalized_result.parent_evidence_id.',
    },
    [{ path: ["view", "kind"], reason: "invalid_value" }],
  );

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

const readBinaryLayout = createAnalysisViewResultReader({
  safeParse: safeParseOwnedBinaryLayout,
});

export function* prepareBinaryLayoutItemProjector(
  parent: AnalysisViewParent,
  view: Extract<AnalysisViewRequest, { readonly kind: "item" }>,
): Generator<void, AnalysisViewProjection["project"]> {
  const layout = readBinaryLayout(parent);
  if (!layout.ok) return () => layout;
  const result = yield* projectBinaryLayoutViewSteps(
    parent,
    layout.value,
    view,
  );
  return () => result;
}

const retainedViewProjectors: {
  readonly [Operation in RetainedViewOperationName]: RetainedViewProjector;
} = {
  inspect_byte_entropy: parsed(byteEntropySchema, projectByteEntropyView),
  inspect_file_strings: projectFileStringsView,
  inspect_binary_layout(parent, view) {
    const layout = readBinaryLayout(parent);
    return layout.ok
      ? projectBinaryLayoutView(parent, layout.value, view)
      : layout;
  },
  analyze_javascript_application(parent, view) {
    const analysis = readJavaScriptParent(parent);
    return analysis.ok
      ? projectJavaScriptApplicationView(parent, analysis.value, view)
      : analysis;
  },
  analyze_function: parsed(functionDossierSchema, projectNativeFunctionView),
  inspect_web_network_capture: projectWebNetworkCaptureView,
  inspect_pcap_capture: projectPcapCaptureView,
  inspect_evtx_archive: projectEvtxArchiveView,
  inspect_nettrace: projectNetTraceView,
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
  inspect_squirrel_package: projectSquirrelPackageView,
  inspect_python_wheel: projectPythonWheelView,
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
  capture_native_ui_scenario: projectNativeUiScenarioView,
  inspect_dart_aot: projectDartAotView,
  inspect_il2cpp_metadata: projectIl2cppMetadataView,
  inspect_apk_signature: projectApkSignatureView,
  inspect_model_artifact: projectModelArtifactView,
  inspect_gpu_code_objects: projectGpuCodeObjectsView,
  match_native_functions: projectNativeFunctionMatchingView,
  compare_artifacts: projectArtifactComparisonView,
  compare_bundles: projectBundleComparisonView,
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
  decompile_jvm_artifact: projectJvmSourceView,
  trace_android_references: projectAndroidReferencesView,
  extract_artifact: projectArtifactExtractionView,
  trace_web_source_location: projectWebSourceLocationView,
};

export interface AnalysisViewAccumulators {
  readonly apiSurface?: WebNetworkApiSurfaceAccumulator | undefined;
  readonly manifest?: EnvironmentManifestAccumulator | undefined;
  readonly state?: EnvironmentStateAccumulator | undefined;
}

export const prepareAnalysisViewProjection = (
  view: AnalysisViewRequest,
): AnalysisViewProjection => {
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
  return prepareSelectedView(view, accumulators);
};

const prepareSelectedView = (
  view: AnalysisViewRequest,
  accumulators: AnalysisViewAccumulators,
): AnalysisViewProjection => {
  const accumulator =
    accumulators.apiSurface ?? accumulators.manifest ?? accumulators.state;
  return createAnalysisViewProjection(
    (parent, bytes) =>
      projectSelectedAnalysisView(parent, view, accumulators, bytes),
    sealAnalysisView,
    accumulator === undefined
      ? undefined
      : (value) => accumulator.admitInlineEvidence(value),
  );
};

export const projectAnalysisView = (
  parent: AnalysisViewParent,
  view: AnalysisViewRequest,
  accumulators: AnalysisViewAccumulators = {},
  evidenceJsonPageBytes = 1,
): Result<AnalysisViewResult, AnalysisError> => {
  const prepared = prepareSelectedView(view, accumulators);
  const projected = prepared.project(parent, evidenceJsonPageBytes);
  return projected.ok ? ok(prepared.seal(projected.value)) : projected;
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
