import type {
  NonToolRetainedViewOperationName,
  RetainedViewOperationName,
} from "../domain/analysisView/retainedViewOperations.js";
import { UEFI_TOOL_CONTRACTS } from "./uefi/uefiToolContracts.js";
import { ANALYSIS_SETTINGS_TOOL_CONTRACTS } from "./analysisSettingsContracts.js";
import { GPU_TOOL_CONTRACTS } from "./gpu/gpuToolContracts.js";
import { CAPTURE_TOOL_CONTRACTS } from "./captures/captureToolContracts.js";
import { SIGNAL_TOOL_CONTRACTS } from "./signals/signalToolContracts.js";
import { WASM_TOOL_CONTRACTS } from "./wasm/wasmToolContracts.js";
import { APK_SIGNATURE_TOOL_CONTRACTS } from "./apkSignature/apkSignatureToolContracts.js";
import { EVM_TOOL_CONTRACTS } from "./evm/evmToolContracts.js";
import { DESKTOP_APPLICATION_TOOL_CONTRACTS } from "./desktopApplicationToolContracts.js";
import { DESKTOP_BUILD_TOOL_CONTRACTS } from "./desktopBuildToolContracts.js";
import { GO_TOOL_CONTRACTS } from "./go/goToolContracts.js";
import { MODEL_TOOL_CONTRACTS } from "./model/modelToolContracts.js";
import { IL2CPP_TOOL_CONTRACTS } from "./il2cpp/il2cppToolContracts.js";
import { RUST_TOOL_CONTRACTS } from "./rust/rustToolContracts.js";
import { LABVIEW_TOOL_CONTRACTS } from "./labview/labviewToolContracts.js";
import { PYTHON_PYC_TOOL_CONTRACTS } from "./python/pythonPycToolContracts.js";
import { BAML_TOOL_CONTRACTS } from "./managed/bamlToolContracts.js";
import { PROTOBUF_DESCRIPTOR_TOOL_CONTRACTS } from "./managed/protobufDescriptorToolContracts.js";
import { MANAGED_FEATURE_INVENTORY_TOOL_CONTRACTS } from "./managed/managedFeatureInventoryToolContracts.js";
import { DEB_PACKAGE_TOOL_CONTRACTS } from "./deb/debPackageToolContracts.js";
import { NUGET_NUPKG_TOOL_CONTRACTS } from "./nuget/nupkgToolContracts.js";
import { VSIX_PACKAGE_TOOL_CONTRACTS } from "./vsix/vsixPackageToolContracts.js";
import { OCI_IMAGE_LAYOUT_TOOL_CONTRACTS } from "./oci/ociImageLayoutToolContracts.js";
import { YARA_TOOL_CONTRACTS } from "./yara/yaraToolContracts.js";
import { ERLANG_BEAM_TOOL_CONTRACTS } from "./erlang/beamToolContracts.js";
import { V8_CODE_CACHE_TOOL_CONTRACTS } from "./v8/v8CodeCacheToolContracts.js";
import { MAVEN_GRADLE_METADATA_TOOL_CONTRACTS } from "./java/mavenGradleMetadataToolContracts.js";
import { SQLITE_TOOL_CONTRACTS } from "./sqlite/sqliteToolContracts.js";
import { ANALYSIS_VIEW_TOOL_CONTRACTS } from "./analysisViewToolContracts.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "./native/binaryDiagnosticsToolContracts.js";
import { NATIVE_TOOL_CONTRACTS } from "./native/nativeToolContracts.js";
import { ARTIFACT_TOOL_CONTRACTS } from "./artifactToolContracts.js";
import { RELEASE_EXPOSURE_TOOL_CONTRACTS } from "./releaseExposureToolContracts.js";
import { MANAGED_TOOL_CONTRACTS } from "./managed/managedToolContracts.js";
import { FIRMWARE_TOOL_CONTRACTS } from "./firmware/firmwareToolContracts.js";
import { ANDROID_TOOL_CONTRACTS } from "./android/androidToolContracts.js";
import { APKTOOL_TOOL_CONTRACTS } from "./apktool/apktoolToolContracts.js";
import { PCAP_TOOL_CONTRACTS } from "./pcap/pcapToolContracts.js";
import { FLUTTER_TOOL_CONTRACTS } from "./flutter/flutterToolContracts.js";
import { JEB_TOOL_CONTRACTS } from "./jeb/jebToolContracts.js";
import { ADB_TOOL_CONTRACTS } from "./adb/adbToolContracts.js";
import { MANAGED_WORKFLOW_TOOL_CONTRACTS } from "./managed/managedWorkflowToolContracts.js";
import { BROWSER_PROVIDER_TOOL_CONTRACTS } from "./browserProviderToolContracts.js";
import { ELECTRON_TOOL_CONTRACTS } from "./javascript/electronToolContracts.js";
import { JAVASCRIPT_RUNTIME_OBSERVATION_TOOL_CONTRACTS } from "./javascript/javascriptRuntimeObservationToolContracts.js";
import { APPLICATION_TOOL_CONTRACTS } from "./applicationToolContracts.js";
import { WEB_SCRIPT_TOOL_CONTRACTS } from "./webScriptToolContracts.js";
import { WEB_RUNTIME_TOOL_CONTRACTS } from "./webRuntimeToolContracts.js";
import { WEB_NETWORK_CAPTURE_TOOL_CONTRACTS } from "./webNetworkCaptureToolContracts.js";
import { JAVASCRIPT_RECOVERY_TOOL_CONTRACTS } from "./javascript/javascriptRecoveryToolContracts.js";
import { OFFICIAL_TOOL_CONTRACTS } from "./officialToolContracts.js";
import { ENHANCED_TOOL_CONTRACTS } from "./enhancedToolContracts.js";
import { SESSION_TOOL_CONTRACTS } from "./sessionToolContracts.js";
import { CUTTER_TOOL_CONTRACTS } from "./cutterToolContracts.js";
import { REVERSE_ENGINEERING_TOOL_CONTRACTS } from "./reverseEngineeringToolContracts.js";
import { GDB_TOOL_CONTRACTS } from "./gdbToolContracts.js";
import { RIZIN_DEBUG_TOOL_CONTRACTS } from "./rizinDebugToolContracts.js";
import { FRIDA_TOOL_CONTRACTS } from "./fridaToolContracts.js";
import { ENVIRONMENT_TOOL_CONTRACTS } from "./environmentToolContracts.js";
import { BROWSER_TOOL_CONTRACTS } from "./browserToolContracts.js";
import { BROWSER_SCENARIO_TOOL_CONTRACTS } from "./browserScenarioToolContracts.js";

/**
 * Canonical contract-array owners in public catalog order. Each public
 * contract belongs to exactly one of these groups.
 */
const CATALOG_CONTRACT_GROUPS = {
  ANALYSIS_SETTINGS_TOOL_CONTRACTS,
  OFFICIAL_TOOL_CONTRACTS,
  ENHANCED_TOOL_CONTRACTS,
  NATIVE_TOOL_CONTRACTS,
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  ANALYSIS_VIEW_TOOL_CONTRACTS,
  ARTIFACT_TOOL_CONTRACTS,
  RELEASE_EXPOSURE_TOOL_CONTRACTS,
  DESKTOP_APPLICATION_TOOL_CONTRACTS,
  EVM_TOOL_CONTRACTS,
  GO_TOOL_CONTRACTS,
  IL2CPP_TOOL_CONTRACTS,
  MODEL_TOOL_CONTRACTS,
  GPU_TOOL_CONTRACTS,
  RUST_TOOL_CONTRACTS,
  LABVIEW_TOOL_CONTRACTS,
  PYTHON_PYC_TOOL_CONTRACTS,
  DEB_PACKAGE_TOOL_CONTRACTS,
  NUGET_NUPKG_TOOL_CONTRACTS,
  VSIX_PACKAGE_TOOL_CONTRACTS,
  BAML_TOOL_CONTRACTS,
  OCI_IMAGE_LAYOUT_TOOL_CONTRACTS,
  YARA_TOOL_CONTRACTS,
  ERLANG_BEAM_TOOL_CONTRACTS,
  V8_CODE_CACHE_TOOL_CONTRACTS,
  MAVEN_GRADLE_METADATA_TOOL_CONTRACTS,
  WASM_TOOL_CONTRACTS,
  APK_SIGNATURE_TOOL_CONTRACTS,
  SQLITE_TOOL_CONTRACTS,
  CAPTURE_TOOL_CONTRACTS,
  SIGNAL_TOOL_CONTRACTS,
  MANAGED_TOOL_CONTRACTS,
  PROTOBUF_DESCRIPTOR_TOOL_CONTRACTS,
  MANAGED_FEATURE_INVENTORY_TOOL_CONTRACTS,
  ANDROID_TOOL_CONTRACTS,
  APKTOOL_TOOL_CONTRACTS,
  PCAP_TOOL_CONTRACTS,
  FLUTTER_TOOL_CONTRACTS,
  JEB_TOOL_CONTRACTS,
  ADB_TOOL_CONTRACTS,
  FIRMWARE_TOOL_CONTRACTS,
  UEFI_TOOL_CONTRACTS,
  MANAGED_WORKFLOW_TOOL_CONTRACTS,
  BROWSER_PROVIDER_TOOL_CONTRACTS,
  ELECTRON_TOOL_CONTRACTS,
  JAVASCRIPT_RUNTIME_OBSERVATION_TOOL_CONTRACTS,
  APPLICATION_TOOL_CONTRACTS,
  WEB_SCRIPT_TOOL_CONTRACTS,
  WEB_RUNTIME_TOOL_CONTRACTS,
  WEB_NETWORK_CAPTURE_TOOL_CONTRACTS,
  ENVIRONMENT_TOOL_CONTRACTS,
  DESKTOP_BUILD_TOOL_CONTRACTS,
  JAVASCRIPT_RECOVERY_TOOL_CONTRACTS,
  SESSION_TOOL_CONTRACTS,
  CUTTER_TOOL_CONTRACTS,
  REVERSE_ENGINEERING_TOOL_CONTRACTS,
  GDB_TOOL_CONTRACTS,
  RIZIN_DEBUG_TOOL_CONTRACTS,
  FRIDA_TOOL_CONTRACTS,
} as const;

/**
 * Every named contract group: the catalog groups above plus provider-owned
 * subsets of one of them, which capability declarations may select whole.
 */
export const TOOL_CONTRACT_GROUPS = {
  ...CATALOG_CONTRACT_GROUPS,
  // Both are subsets of BROWSER_PROVIDER_TOOL_CONTRACTS.
  BROWSER_TOOL_CONTRACTS,
  BROWSER_SCENARIO_TOOL_CONTRACTS,
} as const;

export type ToolContractGroupId = keyof typeof TOOL_CONTRACT_GROUPS;

type CatalogContract =
  (typeof CATALOG_CONTRACT_GROUPS)[keyof typeof CATALOG_CONTRACT_GROUPS][number];

type UnknownRetainedViewOperation = Exclude<
  RetainedViewOperationName,
  CatalogContract["name"] | NonToolRetainedViewOperationName
>;
type NonToolOverlappingCatalog = Extract<
  NonToolRetainedViewOperationName,
  CatalogContract["name"]
>;
type UnregisteredNonToolRetainedViewOperation = Exclude<
  NonToolRetainedViewOperationName,
  RetainedViewOperationName
>;
type CheckedToolOperationName<
  UnknownRetained extends never,
  NonToolInCatalog extends never,
  UnregisteredNonTool extends never,
> = [UnknownRetained, NonToolInCatalog, UnregisteredNonTool] extends [
  never,
  never,
  never,
]
  ? CatalogContract["name"]
  : never;

/**
 * Every public MCP tool operation name declared in the contract catalog.
 * The constraint fails typecheck, naming the operation, when
 * `RETAINED_VIEW_OPERATIONS` and `NonToolRetainedViewOperationName` drift
 * from `TOOL_CONTRACTS`.
 */
export type ToolOperationName = CheckedToolOperationName<
  UnknownRetainedViewOperation,
  NonToolOverlappingCatalog,
  UnregisteredNonToolRetainedViewOperation
>;

/** Complete ordered public inventory used by registration and verification. */
export const TOOL_CONTRACTS: readonly CatalogContract[] = Object.values(
  CATALOG_CONTRACT_GROUPS,
).flat();

/** Public tool contract paired with its canonical catalog index. */
export interface ToolContractEntry {
  readonly contract: CatalogContract;
  readonly index: number;
}

const TOOL_CONTRACTS_BY_NAME: ReadonlyMap<string, ToolContractEntry> = new Map(
  TOOL_CONTRACTS.map((contract, index) => [contract.name, { contract, index }]),
);

/** Resolve a public contract entry in catalog order in O(1). */
export const toolContractEntry = (
  name: string,
): ToolContractEntry | undefined => TOOL_CONTRACTS_BY_NAME.get(name);

/** Resolve a public contract by name while retaining its exact schema types. */
export const toolContract = <Name extends ToolOperationName>(
  name: Name,
): Extract<CatalogContract, { readonly name: Name }> => {
  const contract = TOOL_CONTRACTS_BY_NAME.get(name)?.contract as
    | Extract<CatalogContract, { readonly name: Name }>
    | undefined;
  if (contract === undefined) throw new Error(`Missing tool contract: ${name}`);
  return contract;
};
