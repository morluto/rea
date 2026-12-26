import {
  tizenPackageSummaryViewResultSchema,
  webosPackageSummaryViewResultSchema,
} from "./summarySchemas/tvPackageSummarySchema.js";
import { nativeByteReadSummaryViewResultSchema } from "./summarySchemas/nativeByteReadSummarySchema.js";
import { fileStringsSummaryViewResultSchema } from "./summarySchemas/fileStringsSummarySchema.js";
import { z } from "zod";
import {
  NATIVE_INVENTORY_OPERATIONS,
  NATIVE_OBSERVATION_OPERATIONS,
} from "../native/nativeOperations.js";
import {
  eachOf,
  type RetainedViewOperationName,
} from "./retainedViewOperations.js";
import {
  androidClassSummaryViewResultSchema,
  androidJniSummaryViewResultSchema,
  androidMethodSummaryViewResultSchema,
  androidPackageSummaryViewResultSchema,
  androidReferencesSummaryViewResultSchema,
} from "./summarySchemas/androidSummarySchemas.js";
import { apiContractSummaryViewResultSchema } from "./summarySchemas/apiContractSummarySchemas.js";
import { apkSignatureSummaryViewResultSchema } from "./summarySchemas/apkSignatureSummarySchema.js";
import { jvmSourceSummaryViewResultSchema } from "./summarySchemas/jvmSourceSummarySchema.js";
import { apktoolResourcesSummaryViewResultSchema } from "./summarySchemas/apktoolResourcesSummarySchemas.js";
import { artifactExtractionSummaryViewResultSchema } from "./summarySchemas/artifactExtractionSummarySchemas.js";
import { artifactComparisonSummaryViewResultSchema } from "./summarySchemas/artifactComparisonSummarySchema.js";
import { bundleComparisonSummaryViewResultSchema } from "./summarySchemas/bundleComparisonSummarySchema.js";
import { artifactFamilyClusteringSummaryViewResultSchema } from "./summarySchemas/artifactFamilyClusteringSummarySchema.js";
import { artifactInventorySummaryViewResultSchema } from "./summarySchemas/artifactInventorySummarySchema.js";
import { bamlDocumentSummaryViewResultSchema } from "./summarySchemas/bamlDocumentSummarySchema.js";
import { batchDecompileSummaryViewResultSchema } from "./summarySchemas/batchDecompileSummarySchema.js";
import { binaryLayoutSummaryViewResultSchema } from "./summarySchemas/binaryLayoutSummarySchema.js";
import { browserScenarioSummaryViewResultSchema } from "./summarySchemas/browserScenarioSummarySchema.js";
import { nativeUiScenarioSummaryViewResultSchema } from "./nativeUiScenarioView.js";
import { byteEntropySummaryViewResultSchema } from "./summarySchemas/byteEntropySummarySchema.js";
import { dartAotSummaryViewResultSchema } from "./summarySchemas/dartAotSummarySchema.js";
import { debPackageSummaryViewResultSchema } from "./summarySchemas/debPackageSummarySchema.js";
import { desktopApplicationSummaryViewResultSchema } from "./summarySchemas/desktopApplicationSummarySchema.js";
import { devicetreeSummaryViewResultSchema } from "./summarySchemas/devicetreeSummarySchema.js";
import { elfDependenciesSummaryViewResultSchema } from "./summarySchemas/elfDependenciesSummarySchema.js";
import { endpointComparisonSummaryViewResultSchema } from "./summarySchemas/endpointComparisonSummarySchemas.js";
import { erlangBeamSummaryViewResultSchema } from "./summarySchemas/erlangBeamSummarySchemas.js";
import { espNvsSummaryViewResultSchema } from "./summarySchemas/espNvsSummarySchema.js";
import { evmInterfaceSummaryViewResultSchema } from "./summarySchemas/evmInterfaceSummarySchema.js";
import { evtxArchiveSummaryViewResultSchema } from "./summarySchemas/evtxArchiveSummarySchema.js";
import { netTraceSummaryViewResultSchema } from "./summarySchemas/netTraceSummarySchema.js";
import { featureTraceSummaryViewResultSchema } from "./summarySchemas/featureTraceSummarySchemas.js";
import { firmwareMmioSummaryViewResultSchema } from "./summarySchemas/firmwareMmioSummarySchema.js";
import { firmwareVectorTableSummaryViewResultSchema } from "./summarySchemas/firmwareVectorTableSummarySchema.js";
import { fridaSessionStatusSummaryViewResultSchema } from "./summarySchemas/fridaSessionStatusSummarySchema.js";
import { gdbCommandSummaryViewResultSchema } from "./summarySchemas/gdbCommandSummarySchema.js";
import { goBinarySummaryViewResultSchema } from "./summarySchemas/goBinarySummarySchema.js";
import { gpuCodeObjectsSummaryViewResultSchema } from "./summarySchemas/gpuCodeObjectsSummarySchemas.js";
import { il2cppMetadataSummaryViewResultSchema } from "./summarySchemas/il2cppMetadataSummarySchema.js";
import { interfaceBuilderSummaryViewResultSchema } from "./summarySchemas/interfaceBuilderSummarySchema.js";
import { javascriptApplicationSummaryViewResultSchema } from "./summarySchemas/javascriptApplicationSummarySchema.js";
import { labviewArtifactSummaryViewResultSchema } from "./summarySchemas/labviewArtifactSummarySchema.js";
import { machoSummaryViewResultSchema } from "./summarySchemas/machoSummarySchema.js";
import { managedFeatureInventorySummaryViewResultSchema } from "./summarySchemas/managedFeatureInventorySummarySchema.js";
import {
  managedArtifactSummaryViewResultSchema,
  managedMemberSummaryViewResultSchema,
} from "./summarySchemas/managedSummarySchemas.js";
import { modelArtifactSummaryViewResultSchema } from "./summarySchemas/modelArtifactSummarySchemas.js";
import { nativeExportsSummaryViewResultSchema } from "./summarySchemas/nativeExportsSummarySchema.js";
import { nativeFeatureTraceSummaryViewResultSchema } from "./summarySchemas/nativeFeatureTraceSummarySchema.js";
import { nativeFunctionMatchingSummaryViewResultSchema } from "./summarySchemas/nativeFunctionMatchingSummarySchema.js";
import { nativeFunctionSummaryViewResultSchema } from "./summarySchemas/nativeFunctionSummarySchema.js";
import { nativeInventorySummaryViewResultSchema } from "./summarySchemas/nativeInventorySummarySchema.js";
import { nativeLoadImageSummaryViewResultSchema } from "./summarySchemas/nativeLoadImageSummarySchema.js";
import { nativeObservationSummaryViewResultSchemas } from "./summarySchemas/nativeObservationSummarySchemas.js";
import { nativeProcedureReferencesSummaryViewResultSchema } from "./summarySchemas/nativeProcedureReferencesSummarySchema.js";
import { nativeValueTraceSummaryViewResultSchema } from "./summarySchemas/nativeValueTraceSummarySchema.js";
import { nugetNupkgSummaryViewResultSchema } from "./summarySchemas/nugetNupkgSummarySchema.js";
import { pythonWheelSummaryViewResultSchema } from "./summarySchemas/pythonWheelSummarySchema.js";
import { objdumpSummaryViewResultSchema } from "./summarySchemas/objdumpSummarySchema.js";
import { ociImageLayoutSummaryViewResultSchema } from "./summarySchemas/ociImageLayoutSummarySchema.js";
import { pcapCaptureSummaryViewResultSchema } from "./summarySchemas/pcapCaptureSummarySchema.js";
import { peImportsSummaryViewResultSchema } from "./summarySchemas/peImportsSummarySchema.js";
import { peResourcesSummaryViewResultSchema } from "./summarySchemas/peResourcesSummarySchema.js";
import { playwrightTraceSummaryViewResultSchema } from "./summarySchemas/playwrightTraceSummarySchemas.js";
import { procedurePseudocodeSummaryViewResultSchema } from "./summarySchemas/procedurePseudocodeSummarySchema.js";
import { protobufDescriptorsSummaryViewResultSchema } from "./summarySchemas/protobufDescriptorsSummarySchema.js";
import { pythonPycSummaryViewResultSchema } from "./summarySchemas/pythonPycSummarySchemas.js";
import { rustBinarySummaryViewResultSchema } from "./summarySchemas/rustBinarySummarySchemas.js";
import { sourceToBundleSummaryViewResultSchema } from "./summarySchemas/sourceToBundleSummarySchemas.js";
import { sqliteDatabaseSummaryViewResultSchema } from "./summarySchemas/sqliteDatabaseSummarySchema.js";
import { uefiExtractionSummaryViewResultSchema } from "./summarySchemas/uefiExtractionSummarySchema.js";
import { uefiFirmwareSummaryViewResultSchema } from "./summarySchemas/uefiFirmwareSummarySchema.js";
import { uniffiLibrarySummaryViewResultSchema } from "./summarySchemas/uniffiLibrarySummarySchema.js";
import { vsixPackageSummaryViewResultSchema } from "./summarySchemas/vsixPackageSummarySchema.js";
import { wasmArtifactSummaryViewResultSchema } from "./summarySchemas/wasmArtifactSummarySchema.js";
import { webBundleSummaryViewResultSchema } from "./summarySchemas/webBundleSummarySchemas.js";
import { webExecutionSummaryViewResultSchema } from "./summarySchemas/webExecutionSummarySchemas.js";
import { webNetworkCaptureSummaryViewResultSchema } from "./summarySchemas/webNetworkCaptureSummarySchema.js";
import { webPageSummaryViewResultSchema } from "./summarySchemas/webPageSummarySchemas.js";
import { webSourceLocationSummaryViewResultSchema } from "./summarySchemas/webSourceLocationSummarySchemas.js";

const nativeObservationSummaryViewResultSchema = z.discriminatedUnion(
  "parent_operation",
  [
    nativeObservationSummaryViewResultSchemas.procedure_address,
    nativeObservationSummaryViewResultSchemas.procedure_callees,
    nativeObservationSummaryViewResultSchemas.procedure_callers,
    nativeObservationSummaryViewResultSchemas.xrefs,
    nativeObservationSummaryViewResultSchemas.resolve_containing_procedure,
    nativeObservationSummaryViewResultSchemas.get_call_graph,
  ],
);

const retainedSummaryViewResultSchemas = {
  trace_web_source_location: webSourceLocationSummaryViewResultSchema,
  procedure_pseudo_code: procedurePseudocodeSummaryViewResultSchema,
  ...eachOf(
    NATIVE_OBSERVATION_OPERATIONS,
    nativeObservationSummaryViewResultSchema,
  ),
  trace_native_values: nativeValueTraceSummaryViewResultSchema,
  inspect_erlang_beam: erlangBeamSummaryViewResultSchema,
  inspect_devicetree: devicetreeSummaryViewResultSchema,
  inspect_evtx_archive: evtxArchiveSummaryViewResultSchema,
  inspect_nettrace: netTraceSummaryViewResultSchema,
  inspect_esp_nvs: espNvsSummaryViewResultSchema,
  inspect_firmware_mmio: firmwareMmioSummaryViewResultSchema,
  inspect_firmware_vector_table: firmwareVectorTableSummaryViewResultSchema,
  inspect_labview_artifact: labviewArtifactSummaryViewResultSchema,
  inspect_uefi_firmware: uefiFirmwareSummaryViewResultSchema,
  extract_uefi_firmware: uefiExtractionSummaryViewResultSchema,
  inspect_python_pyc: pythonPycSummaryViewResultSchema,
  inspect_deb_package: debPackageSummaryViewResultSchema,
  inspect_sqlite_database: sqliteDatabaseSummaryViewResultSchema,
  inspect_native_exports: nativeExportsSummaryViewResultSchema,
  inspect_pe_imports: peImportsSummaryViewResultSchema,
  inspect_pe_resources: peResourcesSummaryViewResultSchema,
  inspect_elf_dependencies: elfDependenciesSummaryViewResultSchema,
  inspect_byte_entropy: byteEntropySummaryViewResultSchema,
  gdb_console: gdbCommandSummaryViewResultSchema,
  inspect_with_objdump: objdumpSummaryViewResultSchema,
  frida_session_status: fridaSessionStatusSummaryViewResultSchema,
  inspect_go_binary: goBinarySummaryViewResultSchema,
  inspect_rust_binary: rustBinarySummaryViewResultSchema,
  inspect_binary_layout: binaryLayoutSummaryViewResultSchema,
  inspect_desktop_application: desktopApplicationSummaryViewResultSchema,
  analyze_javascript_application: javascriptApplicationSummaryViewResultSchema,
  inspect_artifact: artifactInventorySummaryViewResultSchema,
  inventory_artifact: artifactInventorySummaryViewResultSchema,
  inspect_wasm_artifact: wasmArtifactSummaryViewResultSchema,
  inspect_macho: machoSummaryViewResultSchema,
  decode_interface_builder: interfaceBuilderSummaryViewResultSchema,
  inspect_evm_interface: evmInterfaceSummaryViewResultSchema,
  inspect_managed_artifact: managedArtifactSummaryViewResultSchema,
  inspect_managed_members: managedMemberSummaryViewResultSchema,
  inspect_web_network_capture: webNetworkCaptureSummaryViewResultSchema,
  capture_browser_scenario: browserScenarioSummaryViewResultSchema,
  capture_native_ui_scenario: nativeUiScenarioSummaryViewResultSchema,
  inspect_android_package: androidPackageSummaryViewResultSchema,
  inspect_android_jni_bindings: androidJniSummaryViewResultSchema,
  inspect_android_class: androidClassSummaryViewResultSchema,
  inspect_android_method: androidMethodSummaryViewResultSchema,
  inspect_pcap_capture: pcapCaptureSummaryViewResultSchema,
  inspect_dart_aot: dartAotSummaryViewResultSchema,
  inspect_il2cpp_metadata: il2cppMetadataSummaryViewResultSchema,
  inspect_apk_signature: apkSignatureSummaryViewResultSchema,
  inspect_model_artifact: modelArtifactSummaryViewResultSchema,
  inspect_gpu_code_objects: gpuCodeObjectsSummaryViewResultSchema,
  ...eachOf(
    NATIVE_INVENTORY_OPERATIONS,
    nativeInventorySummaryViewResultSchema,
  ),
  trace_feature: nativeFeatureTraceSummaryViewResultSchema,
  procedure_references: nativeProcedureReferencesSummaryViewResultSchema,
  inspect_native_load_image: nativeLoadImageSummaryViewResultSchema,
  match_native_functions: nativeFunctionMatchingSummaryViewResultSchema,
  compare_artifacts: artifactComparisonSummaryViewResultSchema,
  compare_bundles: bundleComparisonSummaryViewResultSchema,
  cluster_artifacts: artifactFamilyClusteringSummaryViewResultSchema,
  analyze_function: nativeFunctionSummaryViewResultSchema,
  compare_source_to_bundle: sourceToBundleSummaryViewResultSchema,
  compare_static_and_observed_endpoints:
    endpointComparisonSummaryViewResultSchema,
  inspect_api_contract: apiContractSummaryViewResultSchema,
  inspect_playwright_trace: playwrightTraceSummaryViewResultSchema,
  trace_application_feature: featureTraceSummaryViewResultSchema,
  batch_decompile: batchDecompileSummaryViewResultSchema,
  analyze_web_bundle: webBundleSummaryViewResultSchema,
  inspect_web_page: webPageSummaryViewResultSchema,
  observe_web_execution: webExecutionSummaryViewResultSchema,
  decode_android_resources: apktoolResourcesSummaryViewResultSchema,
  decompile_jvm_artifact: jvmSourceSummaryViewResultSchema,
  trace_android_references: androidReferencesSummaryViewResultSchema,
  extract_artifact: artifactExtractionSummaryViewResultSchema,
  inspect_nuget_nupkg: nugetNupkgSummaryViewResultSchema,
  inspect_python_wheel: pythonWheelSummaryViewResultSchema,
  inspect_vsix_package: vsixPackageSummaryViewResultSchema,
  inspect_baml: bamlDocumentSummaryViewResultSchema,
  inspect_uniffi_library: uniffiLibrarySummaryViewResultSchema,
  recover_protobuf_descriptors: protobufDescriptorsSummaryViewResultSchema,
  inventory_managed_features: managedFeatureInventorySummaryViewResultSchema,
  inspect_oci_image_layout: ociImageLayoutSummaryViewResultSchema,
  inspect_native_instruction: null,
  read_bytes: nativeByteReadSummaryViewResultSchema,
  inspect_file_strings: fileStringsSummaryViewResultSchema,
  inspect_tizen_package: tizenPackageSummaryViewResultSchema,
  inspect_webos_package: webosPackageSummaryViewResultSchema,
} as const satisfies {
  readonly [Operation in RetainedViewOperationName]: z.ZodType | null;
};

type RetainedSummaryViewResultSchema = Exclude<
  (typeof retainedSummaryViewResultSchemas)[RetainedViewOperationName],
  null
>;

type MisregisteredSummaryOperation = {
  [
    Operation in RetainedViewOperationName
  ]: (typeof retainedSummaryViewResultSchemas)[Operation] extends z.ZodType
    ? Operation extends z.output<
        (typeof retainedSummaryViewResultSchemas)[Operation]
      >["parent_operation"]
      ? never
      : Operation
    : never;
}[RetainedViewOperationName];
type RegisteredSummary<Misregistered extends never> =
  | Misregistered
  | RetainedSummaryViewResultSchema;

const [firstRetainedSummary, ...laterRetainedSummaries] = [
  ...new Set(Object.values(retainedSummaryViewResultSchemas)),
].filter(
  (schema): schema is RegisteredSummary<MisregisteredSummaryOperation> =>
    schema !== null,
);
if (firstRetainedSummary === undefined)
  throw new Error("No retained summary view is registered.");
export const retainedSummaryViewResultSchema = z.discriminatedUnion(
  "parent_operation",
  [firstRetainedSummary, ...laterRetainedSummaries],
);
