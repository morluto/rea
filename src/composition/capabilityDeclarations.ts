import { CDP_BROWSER_PROVIDER_IDENTITY } from "../domain/comparisonEvidenceIdentity.js";
// oxlint-disable max-lines -- Keep the exhaustive static provenance bindings together; this table has no execution or host-availability logic.
import { UEFI_PROVIDER_IDENTITY } from "../uefi/UefiProviderIdentity.js";
import type { ProviderIdentity } from "../ports/AnalysisProvider.js";
import type {
  TOOL_CONTRACTS,
  ToolContractGroupId,
} from "../contracts/toolContracts.js";
import { ADB_PROVIDER_IDENTITY } from "../adb/AdbProviderIdentity.js";
import { JADX_PROVIDER_IDENTITY } from "../android/JadxRelease.js";
import { LABVIEW_PROVIDER_IDENTITY } from "../labview/LabviewProviderIdentity.js";
import { APK_SIGNATURE_PROVIDER_IDENTITY } from "../apkSignature/ApkSignatureRelease.js";
import { APKTOOL_PROVIDER_IDENTITY } from "../apktool/ApktoolProviderIdentity.js";
import {
  BINARY_NINJA_OPERATIONS,
  BINARY_NINJA_PROVIDER_IDENTITY,
} from "../binaryNinja/BinaryNinjaProviderCapabilities.js";
import {
  HAR_CAPTURE_PROVIDER_IDENTITY,
  MITMPROXY_CAPTURE_PROVIDER_IDENTITY,
  QLOG_CAPTURE_PROVIDER_IDENTITY,
  SAZ_CAPTURE_PROVIDER_IDENTITY,
} from "../browser/history/CaptureProviderIdentities.js";
import {
  CDP_ELECTRON_PROVIDER_IDENTITY,
  PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY,
  PLAYWRIGHT_ELECTRON_ACTIVE_PROVIDER_IDENTITY,
} from "../browser/providerIdentities.js";
import { TSHARK_PROVIDER_IDENTITY } from "../captures/TsharkProviderIdentity.js";
import { CUTTER_PROVIDER_IDENTITY } from "../cutter/CutterProviderIdentity.js";
import {
  ANALYSIS_VIEW_PROVIDER,
  ANDROID_APPLICATION_PROVIDER,
  APPLE_APPLICATION_PROVIDER,
  APPLE_IPS_PROVIDER,
  PRIVACY_MANIFEST_PROVIDER,
  PROVISIONING_PROFILE_PROVIDER,
  ARTIFACT_GRAPH_PROVIDER,
  BINARY_HARDENING_PROVIDER,
  BYTE_ENTROPY_PROVIDER,
  FILE_BYTES_PROVIDER,
  FILE_STRINGS_PROVIDER,
  DEVICETREE_PROVIDER,
  DELPHI_MAP_PROVIDER,
  DWARF_UNITS_PROVIDER,
  NATIVE_TOOLCHAIN_PROVIDER,
  ELF_DEBUG_LINK_PROVIDER,
  ELF_DEPENDENCIES_PROVIDER,
  ELF_NOTES_PROVIDER,
  ELF_UNWIND_RANGES_PROVIDER,
  FIRMWARE_ARCHITECTURE_CANDIDATES_PROVIDER,
  HARMONY_APPLICATION_PROVIDER,
  JAVASCRIPT_APPLICATION_PROVIDER,
  JAVASCRIPT_APPLICATION_WORKFLOW_PROVIDER,
  JAVASCRIPT_RUNTIME_RECONCILIATION_PROVIDER,
  KERNEL_BUILD_CONFIG_PROVIDER,
  KERNEL_MODULE_PROVIDER,
  MACHO_FUNCTION_STARTS_PROVIDER,
  MANAGED_STATIC_PROVIDER,
  MANAGED_WORKFLOW_PROVIDER,
  NATIVE_EXPORTS_PROVIDER,
  NATIVE_INITIALIZERS_PROVIDER,
  PE_CERTIFICATES_PROVIDER,
  PE_IMPORTS_PROVIDER,
  PE_LOAD_CONFIG_PROVIDER,
  PE_UNWIND_RANGES_PROVIDER,
  CPP_CLASSES_PROVIDER,
  PE_OVERLAY_PROVIDER,
  PE_RESOURCES_PROVIDER,
  UNIFFI_LIBRARY_PROVIDER,
  RELEASE_EXPOSURE_PROVIDER,
  ESP_NVS_PROVIDER,
  SOLIDITY_ABI_PAYLOAD_PROVIDER,
  SOLIDITY_METADATA_BINDING_PROVIDER,
  SOLIDITY_SOURCE_MAP_PROVIDER,
  FIRMWARE_MMIO_PROVIDER,
  FIRMWARE_VECTOR_TABLE_PROVIDER,
  WEB_SCRIPT_EXPORT_PROVIDER,
  WINDOWS_MINIDUMP_PROVIDER,
  WINDOWS_SHORTCUT_PROVIDER,
} from "../domain/investigationProviders.js";
import { SQLITE_PROVIDER_IDENTITY } from "../domain/sqlite/SqliteProviderIdentity.js";
import {
  WEB_MODULE_TRACE_PROVIDER,
  WEB_SOURCE_LOCATION_PROVIDER,
} from "../domain/webTraceProviders.js";
import { ELECTRON_FUSE_PROVIDER_IDENTITY } from "../electron/ElectronFuseProviderIdentity.js";
import { ERLANG_BEAM_PROVIDER_IDENTITY } from "../erlang/ErlangBeamProviderIdentity.js";
import { V8_CODE_CACHE_PROVIDER_IDENTITY } from "../v8/V8CodeCacheProviderIdentity.js";
import { JVM_DEBUG_METADATA_PROVIDER } from "../domain/java/jvmDebugMetadataReport.js";
import { MAVEN_GRADLE_METADATA_PROVIDER_IDENTITY } from "../java/MavenGradleMetadataProviderIdentity.js";
import { EVMOLE_PROVIDER_IDENTITY } from "../evm/EvmoleProviderIdentity.js";
import {
  BINWALK_PROVIDER_IDENTITY,
  UNBLOB_PROVIDER_IDENTITY,
} from "../firmware/FirmwareProviderIdentities.js";
import { FLUTTER_PROVIDER_IDENTITY } from "../flutter/FlutterProviderIdentity.js";
import { FRIDA_PROVIDER_IDENTITY } from "../frida/FridaProviderIdentity.js";
import { GDB_PROVIDER_IDENTITY } from "../gdb/GdbProviderIdentity.js";
import {
  GHIDRA_OPERATIONS,
  GHIDRA_PROVIDER_IDENTITY,
} from "../ghidra/GhidraProviderMetadata.js";
import { GO_BINARY_PROVIDER_IDENTITY } from "../go/GoBinaryProviderIdentity.js";
import { GPU_CODE_OBJECTS_PROVIDER_IDENTITY } from "../gpu/GpuCodeObjectsProviderIdentity.js";
import {
  HOPPER_OPERATIONS,
  HOPPER_PROVIDER_IDENTITY,
} from "../hopper/HopperProviderMetadata.js";
import {
  IDA_OPERATIONS,
  IDA_PROVIDER_IDENTITY,
} from "../ida/IdaProviderMetadata.js";
import { IL2CPP_METADATA_PROVIDER_IDENTITY } from "../il2cpp/Il2CppMetadataProviderIdentity.js";
import { V8_INSPECTOR_PROVIDER_IDENTITY } from "../inspector/providerIdentity.js";
import { WAKARU_PROVIDER_IDENTITY } from "../javascript/recovery/WakaruProviderIdentity.js";
import { VINEFLOWER_PROVIDER_IDENTITY } from "../jvm/VineflowerProviderIdentity.js";
import { JEB_PROVIDER_IDENTITY } from "../jeb/JebProviderIdentity.js";
import {
  KUNA_OPERATIONS,
  KUNA_PROVIDER_IDENTITY,
} from "../kuna/KunaProviderMetadata.js";
import { MODEL_ARTIFACT_PROVIDER_IDENTITY } from "../model/ModelArtifactProviderIdentity.js";
import { NATIVE_MACOS_PROVIDER_IDENTITY } from "../native/NativeMacosProviderIdentity.js";
import { NATIVE_UI_PROVIDER_IDENTITY } from "../native/NativeUiProviderIdentity.js";
import { NATIVE_WINDOWS_PROVIDER_IDENTITY } from "../native/NativeWindowsProviderIdentity.js";
import { PWNTOOLS_PROVIDER_IDENTITY } from "../native/pwntools/PwntoolsProviderIdentity.js";
import { OBJDUMP_PROVIDER_IDENTITY } from "../objdump/ObjdumpProviderIdentity.js";
import { PCAP_PROVIDER_IDENTITY } from "../pcap/PcapProviderIdentity.js";
import { NUGET_NUPKG_PROVIDER_IDENTITY } from "../nuget/NugetNupkgProviderIdentity.js";
import { PYTHON_WHEEL_PROVIDER_IDENTITY } from "../python/PythonWheelProviderIdentity.js";
import { VSIX_PACKAGE_PROVIDER_IDENTITY } from "../vsix/VsixPackageProviderIdentity.js";
import { OCI_IMAGE_LAYOUT_PROVIDER_IDENTITY } from "../oci/OciImageLayoutProviderIdentity.js";
import { YARA_PROVIDER_IDENTITY } from "../yara/YaraProviderIdentity.js";
import { PYTHON_PYC_PROVIDER_IDENTITY } from "../python/PythonPycProviderIdentity.js";
import { BAML_PROVIDER_IDENTITY } from "../dotnet/baml/BamlProviderIdentity.js";
import { PROTOBUF_DESCRIPTORS_PROVIDER_IDENTITY } from "../dotnet/protobuf/ProtobufDescriptorsProviderIdentity.js";
import { MANAGED_FEATURE_INVENTORY_PROVIDER_IDENTITY } from "../dotnet/features/ManagedFeatureInventoryProviderIdentity.js";
import { DEB_PACKAGE_PROVIDER_IDENTITY } from "../deb/DebPackageProviderIdentity.js";
import { RADARE2_PROVIDER_IDENTITY } from "../radare2/Radare2Command.js";
import { RADIFF2_PROVIDER_IDENTITY } from "../radare2/Radiff2Command.js";
import { RABIN2_PROVIDER_IDENTITY } from "../radare2/Rabin2Command.js";
import { RASM2_PROVIDER_IDENTITY } from "../radare2/Rasm2Command.js";
import { RAFIND2_PROVIDER_IDENTITY } from "../radare2/Rafind2Command.js";
import { RAHASH2_PROVIDER_IDENTITY } from "../radare2/Rahash2Command.js";
import { RASIGN2_PROVIDER_IDENTITY } from "../radare2/Rasign2Command.js";
import { RADARE2_SESSION_PROVIDER_IDENTITY } from "../radare2/Radare2SessionManager.js";
import { RIZIN_DEBUGGER_PROVIDER_IDENTITY } from "../rizin/RizinDebuggerProviderIdentity.js";
import { RIZIN_PROVIDER_IDENTITY } from "../rizin/RizinProviderIdentity.js";
import { RUST_BINARY_PROVIDER_IDENTITY } from "../rust/RustBinaryProviderIdentity.js";
import { SIGROK_PROVIDER_IDENTITY } from "../signals/SigrokProviderIdentity.js";
import { WABT_PROVIDER_IDENTITY } from "../wasm/WabtRelease.js";

type CanonicalOperationName = (typeof TOOL_CONTRACTS)[number]["name"];

export type CapabilityOperationSelection =
  | readonly CanonicalOperationName[]
  | { readonly group: ToolContractGroupId };

export interface CapabilityDeclaration {
  readonly providers: readonly {
    readonly identity: ProviderIdentity;
    readonly operations: CapabilityOperationSelection;
  }[];
}

const providerBinding = <const Operations extends CapabilityOperationSelection>(
  identity: ProviderIdentity,
  operations: Operations,
) => ({ identity, operations });

const singleOperation = <const Operation extends CanonicalOperationName>(
  identity: ProviderIdentity,
  operation: Operation,
) => ({ providers: [providerBinding(identity, [operation])] }) as const;

export const CAPABILITY_DECLARATIONS = {
  adbDevice: {
    providers: [
      providerBinding(ADB_PROVIDER_IDENTITY, { group: "ADB_TOOL_CONTRACTS" }),
    ],
  },
  analysisView: {
    providers: [
      providerBinding(ANALYSIS_VIEW_PROVIDER, {
        group: "ANALYSIS_VIEW_TOOL_CONTRACTS",
      }),
    ],
  },
  android: {
    providers: [
      providerBinding(JADX_PROVIDER_IDENTITY, {
        group: "ANDROID_TOOL_CONTRACTS",
      }),
    ],
  },
  androidApplicationGraph: singleOperation(
    ANDROID_APPLICATION_PROVIDER,
    "project_android_application_graph",
  ),
  apkSignature: {
    providers: [
      providerBinding(APK_SIGNATURE_PROVIDER_IDENTITY, {
        group: "APK_SIGNATURE_TOOL_CONTRACTS",
      }),
    ],
  },
  apktool: {
    providers: [
      providerBinding(APKTOOL_PROVIDER_IDENTITY, {
        group: "APKTOOL_TOOL_CONTRACTS",
      }),
    ],
  },
  binaryNinja: {
    providers: [
      providerBinding(BINARY_NINJA_PROVIDER_IDENTITY, BINARY_NINJA_OPERATIONS),
    ],
  },
  appleApplicationGraph: singleOperation(
    APPLE_APPLICATION_PROVIDER,
    "project_apple_application_graph",
  ),
  appleIps: singleOperation(APPLE_IPS_PROVIDER, "inspect_apple_ips"),
  provisioningProfile: singleOperation(
    PROVISIONING_PROFILE_PROVIDER,
    "inspect_provisioning_profile",
  ),
  privacyManifest: singleOperation(
    PRIVACY_MANIFEST_PROVIDER,
    "inspect_privacy_manifests",
  ),
  applicationWorkflows: {
    providers: [
      providerBinding(JAVASCRIPT_APPLICATION_WORKFLOW_PROVIDER, [
        "build_reconstruction_obligation_ledger",
        "compare_application_versions",
        "compare_javascript_export_shapes",
        "compare_source_to_bundle",
        "evaluate_reconstruction_coverage",
        "guided_workflows",
        "read_guidance_section",
        "search_guidance",
        "trace_application_feature",
        "trace_javascript_semantics",
      ]),
    ],
  },
  artifactGraph: {
    providers: [
      providerBinding(ARTIFACT_GRAPH_PROVIDER, {
        group: "ARTIFACT_TOOL_CONTRACTS",
      }),
    ],
  },
  artifactResources: { providers: [] },
  binaryLayout: singleOperation(
    PWNTOOLS_PROVIDER_IDENTITY,
    "inspect_binary_layout",
  ),
  browserObservation: {
    providers: [
      providerBinding(CDP_BROWSER_PROVIDER_IDENTITY, {
        group: "BROWSER_TOOL_CONTRACTS",
      }),
    ],
  },
  browserScenarioCapture: {
    providers: [
      providerBinding(PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY, {
        group: "BROWSER_SCENARIO_TOOL_CONTRACTS",
      }),
    ],
  },
  byteEntropy: singleOperation(BYTE_ENTROPY_PROVIDER, "inspect_byte_entropy"),
  fileStrings: singleOperation(FILE_STRINGS_PROVIDER, "inspect_file_strings"),
  fileBytes: singleOperation(FILE_BYTES_PROVIDER, "read_file_bytes"),
  cutter: {
    providers: [
      providerBinding(CUTTER_PROVIDER_IDENTITY, {
        group: "CUTTER_TOOL_CONTRACTS",
      }),
    ],
  },
  desktopApplication: {
    providers: [
      providerBinding(ARTIFACT_GRAPH_PROVIDER, {
        group: "DESKTOP_APPLICATION_TOOL_CONTRACTS",
      }),
    ],
  },
  desktopBuildComputers: { providers: [] },
  devicetree: singleOperation(DEVICETREE_PROVIDER, "inspect_devicetree"),
  dwarfUnits: singleOperation(DWARF_UNITS_PROVIDER, "inspect_dwarf_units"),
  delphiMap: singleOperation(DELPHI_MAP_PROVIDER, "inspect_delphi_map"),
  nativeToolchain: singleOperation(
    NATIVE_TOOLCHAIN_PROVIDER,
    "identify_native_toolchain",
  ),
  electronActiveObservation: singleOperation(
    PLAYWRIGHT_ELECTRON_ACTIVE_PROVIDER_IDENTITY,
    "capture_electron_scenario",
  ),
  electronFuses: singleOperation(
    ELECTRON_FUSE_PROVIDER_IDENTITY,
    "inspect_electron_fuses",
  ),
  electronObservation: {
    providers: [
      providerBinding(CDP_ELECTRON_PROVIDER_IDENTITY, [
        "inspect_electron_page",
        "list_electron_targets",
      ]),
    ],
  },
  elfDependencies: singleOperation(
    ELF_DEPENDENCIES_PROVIDER,
    "inspect_elf_dependencies",
  ),
  elfNotes: singleOperation(ELF_NOTES_PROVIDER, "inspect_elf_notes"),
  elfDebugLink: singleOperation(
    ELF_DEBUG_LINK_PROVIDER,
    "inspect_elf_debug_link",
  ),
  nativeInitializers: singleOperation(
    NATIVE_INITIALIZERS_PROVIDER,
    "inspect_native_initializers",
  ),
  elfUnwindRanges: singleOperation(
    ELF_UNWIND_RANGES_PROVIDER,
    "inspect_elf_unwind_ranges",
  ),
  erlangBeam: {
    providers: [
      providerBinding(ERLANG_BEAM_PROVIDER_IDENTITY, {
        group: "ERLANG_BEAM_TOOL_CONTRACTS",
      }),
    ],
  },
  evmInterface: {
    providers: [
      providerBinding(EVMOLE_PROVIDER_IDENTITY, {
        group: "EVM_TOOL_CONTRACTS",
      }),
    ],
  },
  soliditySourceMap: {
    providers: [
      providerBinding(SOLIDITY_SOURCE_MAP_PROVIDER, {
        group: "SOLIDITY_SOURCE_MAP_TOOL_CONTRACTS",
      }),
    ],
  },
  solidityAbiPayload: {
    providers: [
      providerBinding(SOLIDITY_ABI_PAYLOAD_PROVIDER, {
        group: "SOLIDITY_ABI_PAYLOAD_TOOL_CONTRACTS",
      }),
    ],
  },
  solidityMetadata: {
    providers: [
      providerBinding(SOLIDITY_METADATA_BINDING_PROVIDER, {
        group: "SOLIDITY_METADATA_TOOL_CONTRACTS",
      }),
    ],
  },
  firmwareAnalysis: {
    providers: [
      providerBinding(BINWALK_PROVIDER_IDENTITY, ["inspect_firmware_regions"]),
      providerBinding(UNBLOB_PROVIDER_IDENTITY, ["extract_firmware"]),
    ],
  },
  espNvs: singleOperation(ESP_NVS_PROVIDER, "inspect_esp_nvs"),
  firmwareMmio: singleOperation(
    FIRMWARE_MMIO_PROVIDER,
    "inspect_firmware_mmio",
  ),
  firmwareVectorTable: singleOperation(
    FIRMWARE_VECTOR_TABLE_PROVIDER,
    "inspect_firmware_vector_table",
  ),
  uefiAnalysis: {
    providers: [
      providerBinding(UEFI_PROVIDER_IDENTITY, { group: "UEFI_TOOL_CONTRACTS" }),
    ],
  },
  flutter: {
    providers: [
      providerBinding(FLUTTER_PROVIDER_IDENTITY, {
        group: "FLUTTER_TOOL_CONTRACTS",
      }),
    ],
  },
  fridaInstrumentation: {
    providers: [
      providerBinding(FRIDA_PROVIDER_IDENTITY, {
        group: "FRIDA_TOOL_CONTRACTS",
      }),
    ],
  },
  gdbSessions: {
    providers: [
      providerBinding(GDB_PROVIDER_IDENTITY, { group: "GDB_TOOL_CONTRACTS" }),
    ],
  },
  ghidra: {
    providers: [providerBinding(GHIDRA_PROVIDER_IDENTITY, GHIDRA_OPERATIONS)],
  },
  goBinary: {
    providers: [
      providerBinding(GO_BINARY_PROVIDER_IDENTITY, {
        group: "GO_TOOL_CONTRACTS",
      }),
    ],
  },
  gpuCodeObjects: {
    providers: [
      providerBinding(GPU_CODE_OBJECTS_PROVIDER_IDENTITY, {
        group: "GPU_TOOL_CONTRACTS",
      }),
    ],
  },
  harmonyApplicationGraph: singleOperation(
    HARMONY_APPLICATION_PROVIDER,
    "project_harmony_application_graph",
  ),
  hopper: {
    providers: [providerBinding(HOPPER_PROVIDER_IDENTITY, HOPPER_OPERATIONS)],
  },
  ida: {
    providers: [providerBinding(IDA_PROVIDER_IDENTITY, IDA_OPERATIONS)],
  },
  il2cppMetadata: {
    providers: [
      providerBinding(IL2CPP_METADATA_PROVIDER_IDENTITY, {
        group: "IL2CPP_TOOL_CONTRACTS",
      }),
    ],
  },
  javascriptApplication: singleOperation(
    JAVASCRIPT_APPLICATION_PROVIDER,
    "analyze_javascript_application",
  ),
  javascriptRecovery: {
    providers: [
      providerBinding(WAKARU_PROVIDER_IDENTITY, {
        group: "JAVASCRIPT_RECOVERY_TOOL_CONTRACTS",
      }),
    ],
  },
  javascriptRuntimeObservation: {
    providers: [
      providerBinding(V8_INSPECTOR_PROVIDER_IDENTITY, {
        group: "JAVASCRIPT_RUNTIME_OBSERVATION_TOOL_CONTRACTS",
      }),
    ],
  },
  javascriptRuntimeReconciliation: singleOperation(
    JAVASCRIPT_RUNTIME_RECONCILIATION_PROVIDER,
    "reconcile_javascript_runtime",
  ),
  jvm: {
    providers: [
      providerBinding(VINEFLOWER_PROVIDER_IDENTITY, {
        group: "JVM_TOOL_CONTRACTS",
      }),
    ],
  },
  jeb: {
    providers: [
      providerBinding(JEB_PROVIDER_IDENTITY, { group: "JEB_TOOL_CONTRACTS" }),
    ],
  },
  kernelBuildConfig: singleOperation(
    KERNEL_BUILD_CONFIG_PROVIDER,
    "inspect_kernel_build_config",
  ),
  kernelModule: singleOperation(
    KERNEL_MODULE_PROVIDER,
    "inspect_kernel_module",
  ),
  kuna: {
    providers: [providerBinding(KUNA_PROVIDER_IDENTITY, KUNA_OPERATIONS)],
  },
  machoFunctionStarts: singleOperation(
    MACHO_FUNCTION_STARTS_PROVIDER,
    "inspect_macho_function_starts",
  ),
  managedStatic: {
    providers: [
      providerBinding(MANAGED_STATIC_PROVIDER, {
        group: "MANAGED_TOOL_CONTRACTS",
      }),
    ],
  },
  managedWorkflow: {
    providers: [
      providerBinding(MANAGED_WORKFLOW_PROVIDER, {
        group: "MANAGED_WORKFLOW_TOOL_CONTRACTS",
      }),
    ],
  },
  modelArtifact: {
    providers: [
      providerBinding(MODEL_ARTIFACT_PROVIDER_IDENTITY, {
        group: "MODEL_TOOL_CONTRACTS",
      }),
    ],
  },
  nativeExports: singleOperation(
    NATIVE_EXPORTS_PROVIDER,
    "inspect_native_exports",
  ),
  nativeMacOS: {
    providers: [
      providerBinding(NATIVE_MACOS_PROVIDER_IDENTITY, [
        "observe_native_calls",
        "inspect_macho",
        "inspect_signature",
        "inspect_plist",
        "list_architectures",
        "demangle_swift",
      ]),
    ],
  },
  nativeUi: {
    providers: [
      providerBinding(NATIVE_UI_PROVIDER_IDENTITY, [
        "observe_native_ui",
        "capture_native_ui_scenario",
      ]),
    ],
  },
  nativeWindows: {
    providers: [
      providerBinding(NATIVE_WINDOWS_PROVIDER_IDENTITY, [
        "sample_windows_process",
      ]),
    ],
  },
  packetCapture: {
    providers: [
      providerBinding(TSHARK_PROVIDER_IDENTITY, {
        group: "CAPTURE_TOOL_CONTRACTS",
      }),
    ],
  },
  pcap: {
    providers: [
      providerBinding(PCAP_PROVIDER_IDENTITY, { group: "PCAP_TOOL_CONTRACTS" }),
    ],
  },
  peCertificates: singleOperation(
    PE_CERTIFICATES_PROVIDER,
    "inspect_pe_certificates",
  ),
  peImports: singleOperation(PE_IMPORTS_PROVIDER, "inspect_pe_imports"),
  peLoadConfig: singleOperation(
    PE_LOAD_CONFIG_PROVIDER,
    "inspect_pe_load_config",
  ),
  cppClasses: singleOperation(CPP_CLASSES_PROVIDER, "inspect_cpp_classes"),
  peUnwindRanges: singleOperation(
    PE_UNWIND_RANGES_PROVIDER,
    "inspect_pe_unwind_ranges",
  ),
  peOverlay: singleOperation(PE_OVERLAY_PROVIDER, "inspect_pe_overlay"),
  binaryHardening: singleOperation(
    BINARY_HARDENING_PROVIDER,
    "inspect_binary_hardening",
  ),
  peResources: singleOperation(PE_RESOURCES_PROVIDER, "inspect_pe_resources"),
  uniffiLibrary: singleOperation(
    UNIFFI_LIBRARY_PROVIDER,
    "inspect_uniffi_library",
  ),
  labviewArtifact: singleOperation(
    LABVIEW_PROVIDER_IDENTITY,
    "inspect_labview_artifact",
  ),
  windowsMinidump: singleOperation(
    WINDOWS_MINIDUMP_PROVIDER,
    "inspect_windows_minidump",
  ),
  windowsShortcut: singleOperation(
    WINDOWS_SHORTCUT_PROVIDER,
    "inspect_windows_shortcut",
  ),
  firmwareArchitectureCandidates: singleOperation(
    FIRMWARE_ARCHITECTURE_CANDIDATES_PROVIDER,
    "inspect_firmware_architecture_candidates",
  ),
  pythonPyc: {
    providers: [
      providerBinding(PYTHON_PYC_PROVIDER_IDENTITY, {
        group: "PYTHON_PYC_TOOL_CONTRACTS",
      }),
    ],
  },
  baml: {
    providers: [
      providerBinding(BAML_PROVIDER_IDENTITY, {
        group: "BAML_TOOL_CONTRACTS",
      }),
    ],
  },
  protobufDescriptors: {
    providers: [
      providerBinding(PROTOBUF_DESCRIPTORS_PROVIDER_IDENTITY, {
        group: "PROTOBUF_DESCRIPTOR_TOOL_CONTRACTS",
      }),
    ],
  },
  managedFeatureInventory: {
    providers: [
      providerBinding(MANAGED_FEATURE_INVENTORY_PROVIDER_IDENTITY, {
        group: "MANAGED_FEATURE_INVENTORY_TOOL_CONTRACTS",
      }),
    ],
  },
  debPackage: {
    providers: [
      providerBinding(DEB_PACKAGE_PROVIDER_IDENTITY, {
        group: "DEB_PACKAGE_TOOL_CONTRACTS",
      }),
    ],
  },
  nugetNupkg: {
    providers: [
      providerBinding(NUGET_NUPKG_PROVIDER_IDENTITY, {
        group: "NUGET_NUPKG_TOOL_CONTRACTS",
      }),
    ],
  },
  pythonWheel: {
    providers: [
      providerBinding(PYTHON_WHEEL_PROVIDER_IDENTITY, {
        group: "PYTHON_WHEEL_TOOL_CONTRACTS",
      }),
    ],
  },
  vsixPackage: {
    providers: [
      providerBinding(VSIX_PACKAGE_PROVIDER_IDENTITY, {
        group: "VSIX_PACKAGE_TOOL_CONTRACTS",
      }),
    ],
  },
  ociImageLayout: {
    providers: [
      providerBinding(OCI_IMAGE_LAYOUT_PROVIDER_IDENTITY, {
        group: "OCI_IMAGE_LAYOUT_TOOL_CONTRACTS",
      }),
    ],
  },
  yaraMatches: {
    providers: [
      providerBinding(YARA_PROVIDER_IDENTITY, {
        group: "YARA_TOOL_CONTRACTS",
      }),
    ],
  },
  releaseExposure: {
    providers: [
      providerBinding(RELEASE_EXPOSURE_PROVIDER, {
        group: "RELEASE_EXPOSURE_TOOL_CONTRACTS",
      }),
    ],
  },
  v8CodeCache: {
    providers: [
      providerBinding(V8_CODE_CACHE_PROVIDER_IDENTITY, {
        group: "V8_CODE_CACHE_TOOL_CONTRACTS",
      }),
    ],
  },
  mavenGradleMetadata: {
    providers: [
      providerBinding(MAVEN_GRADLE_METADATA_PROVIDER_IDENTITY, {
        group: "MAVEN_GRADLE_METADATA_TOOL_CONTRACTS",
      }),
    ],
  },
  jvmDebugMetadata: {
    providers: [
      providerBinding(JVM_DEBUG_METADATA_PROVIDER, {
        group: "JVM_DEBUG_METADATA_TOOL_CONTRACTS",
      }),
    ],
  },
  recordedCrash: singleOperation(
    PWNTOOLS_PROVIDER_IDENTITY,
    "inspect_recorded_crash",
  ),
  reverseEngineering: {
    providers: [
      providerBinding(OBJDUMP_PROVIDER_IDENTITY, ["inspect_with_objdump"]),
      providerBinding(RIZIN_PROVIDER_IDENTITY, ["execute_rizin_command"]),
      providerBinding(RADARE2_PROVIDER_IDENTITY, [
        "execute_radare2_command",
        "inspect_with_radare2",
        "analyze_function_with_radare2",
      ]),
      providerBinding(RADIFF2_PROVIDER_IDENTITY, ["compare_with_radiff2"]),
      providerBinding(RABIN2_PROVIDER_IDENTITY, ["inspect_with_rabin2"]),
      providerBinding(RASM2_PROVIDER_IDENTITY, ["execute_rasm2"]),
      providerBinding(RAFIND2_PROVIDER_IDENTITY, ["inspect_with_rafind2"]),
      providerBinding(RAHASH2_PROVIDER_IDENTITY, ["execute_rahash2"]),
      providerBinding(RASIGN2_PROVIDER_IDENTITY, ["inspect_with_rasign2"]),
    ],
  },
  radare2Sessions: {
    providers: [
      providerBinding(RADARE2_SESSION_PROVIDER_IDENTITY, {
        group: "RADARE2_SESSION_TOOL_CONTRACTS",
      }),
    ],
  },
  radare2DebugSessions: {
    providers: [
      providerBinding(RADARE2_SESSION_PROVIDER_IDENTITY, {
        group: "RADARE2_DEBUG_SESSION_TOOL_CONTRACTS",
      }),
    ],
  },
  rizinDebugSessions: {
    providers: [
      providerBinding(RIZIN_DEBUGGER_PROVIDER_IDENTITY, {
        group: "RIZIN_DEBUG_TOOL_CONTRACTS",
      }),
    ],
  },
  rustBinary: {
    providers: [
      providerBinding(RUST_BINARY_PROVIDER_IDENTITY, {
        group: "RUST_TOOL_CONTRACTS",
      }),
    ],
  },
  signalRecording: {
    providers: [
      providerBinding(SIGROK_PROVIDER_IDENTITY, {
        group: "SIGNAL_TOOL_CONTRACTS",
      }),
    ],
  },
  sqliteDatabase: {
    providers: [
      providerBinding(SQLITE_PROVIDER_IDENTITY, {
        group: "SQLITE_TOOL_CONTRACTS",
      }),
    ],
  },
  wasmArtifact: singleOperation(
    WABT_PROVIDER_IDENTITY,
    "inspect_wasm_artifact",
  ),
  webModuleTrace: singleOperation(
    WEB_MODULE_TRACE_PROVIDER,
    "trace_web_module_imports",
  ),
  webNetworkCapture: {
    providers: [
      providerBinding(SAZ_CAPTURE_PROVIDER_IDENTITY, {
        group: "WEB_NETWORK_CAPTURE_TOOL_CONTRACTS",
      }),
      providerBinding(HAR_CAPTURE_PROVIDER_IDENTITY, {
        group: "WEB_NETWORK_CAPTURE_TOOL_CONTRACTS",
      }),
      providerBinding(MITMPROXY_CAPTURE_PROVIDER_IDENTITY, {
        group: "WEB_NETWORK_CAPTURE_TOOL_CONTRACTS",
      }),
      providerBinding(QLOG_CAPTURE_PROVIDER_IDENTITY, {
        group: "WEB_NETWORK_CAPTURE_TOOL_CONTRACTS",
      }),
    ],
  },
  webRuntime: {
    providers: [
      providerBinding(CDP_BROWSER_PROVIDER_IDENTITY, {
        group: "WEB_RUNTIME_TOOL_CONTRACTS",
      }),
    ],
  },
  webScriptExport: singleOperation(
    WEB_SCRIPT_EXPORT_PROVIDER,
    "export_web_scripts",
  ),
  webSourceLocation: singleOperation(
    WEB_SOURCE_LOCATION_PROVIDER,
    "trace_web_source_location",
  ),
} as const satisfies Readonly<Record<string, CapabilityDeclaration>>;

export type CapabilityDeclarationId = keyof typeof CAPABILITY_DECLARATIONS;
