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
  isNativeObservationOperation,
  NATIVE_OBSERVATION_OPERATIONS,
} from "../native/nativeObservation.js";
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
import { projectErlangBeamView } from "./erlangBeamView.js";
import { projectPythonPycView } from "./pythonPycView.js";
import { projectDebPackageView } from "./debPackageView.js";
import { projectNugetNupkgView } from "./nugetNupkgView.js";
import { projectVsixPackageView } from "./vsixPackageView.js";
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
import {
  isNativeInventoryOperation,
  NATIVE_INVENTORY_OPERATIONS,
} from "../native/nativeInventory.js";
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
import type { GroupingViewKind } from "./analysisViewShape.js";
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
const readJavaScriptParent = createAnalysisViewResultReader({
  safeParse: safeParseJavaScriptParent,
});
const readByteEntropyParent = createAnalysisViewResultReader(byteEntropySchema);
const readBinaryLayoutParent = createAnalysisViewResultReader({
  safeParse: safeParseOwnedBinaryLayout,
});
const readFunctionDossierParent = createAnalysisViewResultReader(
  functionDossierSchema,
);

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
        'To read this record, retry with view {"kind": "evidence-json"} and follow coverage.next_offset; the pages joined in offset order are the complete record. For a summary receipt, use its normalized_result.parent_evidence_id.',
    },
    [{ path: ["view", "kind"], reason: "invalid_value" }],
  );

import { omitParentFactsFromPage } from "./analysisViewParentFacts.js";

/**
 * Views that state parent facts once: the summary view, summary collections
 * (a routes or bundle summary states its inventory's facts once), and the
 * standalone CycloneDX document, whose rea:limitation properties must stay
 * consistent with the view's limitations and whose document dominates the
 * envelope. Every other view references parent facts by parent_evidence_id.
 */
const statesParentFactsOnce = (view: AnalysisViewRequest): boolean =>
  view.kind === "summary" ||
  ("collection" in view && view.collection === "summary") ||
  view.kind === "cyclonedx";

/** Check a projector result against the result union before sealing it. */
const sealProjected = (
  projected: Result<UnsignedAnalysisView, AnalysisError>,
  parent: AnalysisViewParent,
  view: AnalysisViewRequest,
): Result<AnalysisViewResult, AnalysisError> =>
  projected.ok
    ? ok(
        sealAnalysisView(
          // A page restates nothing the retained parent already states: the
          // summary view (and the parent itself) states those facts once, and
          // every page references them by parent_evidence_id.
          statesParentFactsOnce(view)
            ? projected.value
            : omitParentFactsFromPage(parent, projected.value),
        ),
      )
    : projected;

/** Named source owners for views that need no extra decoder or accumulator. */
type RetainedViewProjector = (
  parent: AnalysisViewParent,
  view: AnalysisViewRequest,
) => Result<UnsignedAnalysisView, AnalysisError>;

/** Register a projector whose inferred result must be in the result union. */
const retain = (
  operation: string,
  project: RetainedViewProjector,
): readonly [string, RetainedViewProjector] => [operation, project];

const retainedViewProjectors = new Map<string, RetainedViewProjector>([
  retain("inspect_evtx_archive", projectEvtxArchiveView),
  retain("procedure_pseudo_code", projectProcedurePseudocodeView),
  retain("inspect_native_instruction", projectNativeInstructionReferencesView),
  retain("trace_feature", projectNativeFeatureTraceView),
  ...NATIVE_OBSERVATION_OPERATIONS.map((operation) =>
    retain(operation, projectNativeObservationView),
  ),
  retain("procedure_references", projectNativeProcedureReferencesView),
  retain("trace_native_values", projectNativeValueTraceView),
  retain("inspect_erlang_beam", projectErlangBeamView),
  retain("inspect_devicetree", projectDevicetreeView),
  retain("inspect_esp_nvs", projectEspNvsView),
  retain("inspect_firmware_mmio", projectFirmwareMmioView),
  retain("inspect_firmware_vector_table", projectFirmwareVectorTableView),
  retain("inspect_labview_artifact", projectLabviewArtifactView),
  retain("inspect_uefi_firmware", projectUefiFirmwareView),
  retain("extract_uefi_firmware", projectUefiExtractionView),
  retain("inspect_native_exports", projectNativeExportsView),
  retain("inspect_pe_imports", projectPeImportsView),
  retain("inspect_pe_resources", projectPeResourcesView),
  retain("inspect_elf_dependencies", projectElfDependenciesView),
  retain("inspect_native_load_image", projectNativeLoadImageView),
  retain("inspect_python_pyc", projectPythonPycView),
  retain("inspect_deb_package", projectDebPackageView),
  retain("inspect_nuget_nupkg", projectNugetNupkgView),
  retain("inspect_vsix_package", projectVsixPackageView),
  retain("inspect_oci_image_layout", projectOciImageLayoutView),
  retain("frida_session_status", projectFridaSessionStatusView),
  retain("gdb_console", projectCommandObservationView),
  retain("inspect_with_objdump", projectCommandObservationView),
  retain("inspect_go_binary", projectGoBinaryView),
  retain("inspect_rust_binary", projectRustBinaryView),
  ...NATIVE_INVENTORY_OPERATIONS.map((operation) =>
    retain(operation, projectNativeInventoryView),
  ),
  retain("inspect_desktop_application", projectDesktopApplicationView),
  retain("inspect_wasm_artifact", projectWasmArtifactView),
  retain("inspect_macho", projectMachoView),
  retain("decode_interface_builder", projectInterfaceBuilderView),
  retain("inspect_evm_interface", projectEvmInterfaceView),
  retain("inspect_managed_artifact", projectManagedArtifactView),
  retain("inspect_managed_members", projectManagedMemberView),
  retain("inspect_android_package", projectAndroidPackageView),
  retain("inspect_android_class", projectAndroidClassView),
  retain("inspect_android_method", projectAndroidSymbolSummary),
  retain("inspect_android_jni_bindings", projectAndroidJniView),
  retain("capture_browser_scenario", projectBrowserScenarioView),
  retain("inspect_dart_aot", projectDartAotView),
  retain("inspect_il2cpp_metadata", projectIl2cppMetadataView),
  retain("inspect_apk_signature", projectApkSignatureView),
  retain("inspect_model_artifact", projectModelArtifactView),
  retain("inspect_gpu_code_objects", projectGpuCodeObjectsView),
  retain("match_native_functions", projectNativeFunctionMatchingView),
  retain("compare_source_to_bundle", projectSourceToBundleView),
  retain("inspect_api_contract", projectApiContractView),
  retain("inspect_playwright_trace", projectPlaywrightTraceView),
  retain(
    "compare_static_and_observed_endpoints",
    projectEndpointComparisonView,
  ),
  retain("trace_application_feature", projectFeatureTraceView),
  retain("batch_decompile", projectBatchDecompileView),
  retain("inspect_artifact", projectArtifactInventoryView),
  retain("inventory_artifact", projectArtifactInventoryView),
  retain("analyze_web_bundle", projectWebBundleView),
  retain("inspect_web_page", projectWebPageView),
  retain("observe_web_execution", projectWebExecutionView),
  retain("decode_android_resources", projectApktoolResourcesView),
  retain("trace_android_references", projectAndroidReferencesView),
  retain("extract_artifact", projectArtifactExtractionView),
  retain("trace_web_source_location", projectWebSourceLocationView),
]);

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

type GroupingViewRequest = Extract<
  AnalysisViewRequest,
  { kind: GroupingViewKind }
>;

const isGroupingView = (
  view: AnalysisViewRequest,
): view is GroupingViewRequest =>
  view.kind === "api-surface" ||
  view.kind === "environment-manifest" ||
  view.kind === "environment-state" ||
  view.kind === "environment-coverage";

/** Views that group a capture's records, each under the budget its caller created. */
const projectGroupingView = (
  parent: AnalysisViewParent,
  view: GroupingViewRequest,
  accumulators: AnalysisViewAccumulators,
) => {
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
  return projectEnvironmentStateView(parent, view, accumulators.state);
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
  const expectedPredicate =
    parent.operation === "match_native_functions"
      ? NATIVE_FUNCTION_MATCHING_PREDICATE
      : parent.operation === "analyze_function" ||
          parent.operation === "procedure_references" ||
          parent.operation === "procedure_pseudo_code" ||
          parent.operation === "inspect_native_instruction" ||
          parent.operation === "trace_feature" ||
          parent.operation === "batch_decompile" ||
          isNativeObservationOperation(parent.operation) ||
          isNativeInventoryOperation(parent.operation)
        ? ANALYSIS_EVIDENCE_PREDICATE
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
  if (view.kind === "cyclonedx")
    return sealProjected(projectCycloneDxView(parent, view), parent, view);
  if (view.kind === "recorded-array") {
    return sealProjected(projectRecordedArrayView(parent, view), parent, view);
  }
  if (view.kind === "evidence-json")
    return sealProjected(
      projectEvidenceJsonView(parent, view, evidenceJsonPageBytes),
      parent,
      view,
    );
  if (view.kind === "javascript-routes") {
    const projected = projectJavaScriptRoutesView(parent, view);
    return sealProjected(projected, parent, view);
  }
  if (view.kind === "web-bundle") {
    const projected = projectWebBundleView(parent, view);
    return sealProjected(projected, parent, view);
  }
  if (isGroupingView(view)) {
    const grouped = projectGroupingView(parent, view, accumulators);
    return sealProjected(grouped, parent, view);
  }
  if (parent.operation === "inspect_web_network_capture") {
    const projected = projectWebNetworkCaptureView(parent, view);
    return sealProjected(projected, parent, view);
  }
  if (parent.operation === "inspect_pcap_capture") {
    const projected = projectPcapCaptureView(parent, view);
    return sealProjected(projected, parent, view);
  }
  if (parent.operation === "inspect_byte_entropy") {
    const report = readByteEntropyParent(parent);
    if (!report.ok) return report;
    const projected = projectByteEntropyView(parent, report.value, view);
    return sealProjected(projected, parent, view);
  }
  if (parent.operation === "inspect_binary_layout") {
    const layout = readBinaryLayoutParent(parent);
    if (!layout.ok) return layout;
    const projected = projectBinaryLayoutView(parent, layout.value, view);
    return sealProjected(projected, parent, view);
  }
  if (parent.operation === "analyze_javascript_application") {
    const analysis = readJavaScriptParent(parent);
    if (!analysis.ok) return analysis;
    const projected = projectJavaScriptApplicationView(
      parent,
      analysis.value,
      view,
    );
    return sealProjected(projected, parent, view);
  }
  if (parent.operation === "analyze_function") {
    const native = readFunctionDossierParent(parent);
    if (!native.ok) return native;
    const projected = projectNativeFunctionView(parent, native.value, view);
    return sealProjected(projected, parent, view);
  }
  const project = retainedViewProjectors.get(parent.operation);
  if (project !== undefined) {
    const projected = project(parent, view);
    return sealProjected(projected, parent, view);
  }
  return err(unsupportedParent(parent, view));
};
