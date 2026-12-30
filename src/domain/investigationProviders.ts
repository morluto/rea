export const REA_WORKFLOW_PROVIDER = {
  id: "rea-workflow",
  name: "REA composed investigation workflow",
  version: "1",
} as const;

export const ARTIFACT_GRAPH_PROVIDER = Object.freeze({
  id: "rea-artifact-graph",
  name: "REA safe artifact graph provider",
  version: "1",
} as const);

export const MANAGED_STATIC_PROVIDER = Object.freeze({
  id: "rea-dotnet-static",
  name: "REA managed static analysis provider",
  version: "1",
} as const);

export const PE_RESOURCES_PROVIDER = Object.freeze({
  id: "rea-pe-resources",
  name: "REA PE resource parser",
  version: "1",
} as const);

export const WINDOWS_MINIDUMP_PROVIDER = Object.freeze({
  id: "rea-windows-minidump",
  name: "REA Windows minidump parser",
  version: "1",
} as const);

export const PE_CERTIFICATES_PROVIDER = Object.freeze({
  id: "rea-pe-certificates",
  name: "REA PE certificate parser",
  version: "1",
} as const);

export const AUTOIT_AUTOHOTKEY_PROVIDER = Object.freeze({
  id: "rea-autoit-autohotkey",
  name: "REA AutoIt and AutoHotkey compiled-script reader",
  version: "1",
} as const);

export const PE_IMPORTS_PROVIDER = Object.freeze({
  id: "rea-pe-imports",
  name: "REA PE import parser",
  version: "1",
} as const);

export const UNIFFI_LIBRARY_PROVIDER = Object.freeze({
  id: "rea-uniffi-library",
  name: "REA UniFFI library reader",
  version: "1",
} as const);

export const WINDOWS_SHORTCUT_PROVIDER = Object.freeze({
  id: "rea-windows-shortcut",
  name: "REA Windows shortcut parser",
  version: "1",
} as const);

export const DEVICETREE_PROVIDER = Object.freeze({
  id: "rea-devicetree",
  name: "REA flattened devicetree parser",
  version: "1",
} as const);

export const ELF_NOTES_PROVIDER = Object.freeze({
  id: "rea-elf-notes",
  name: "REA ELF note parser",
  version: "1",
} as const);

export const DWARF_UNITS_PROVIDER = Object.freeze({
  id: "rea-dwarf-units",
  name: "REA DWARF compile-unit parser",
  version: "1",
} as const);

export const DELPHI_MAP_PROVIDER = Object.freeze({
  id: "rea-delphi-map",
  name: "REA Delphi MAP parser",
  version: "1",
} as const);

export const NATIVE_TOOLCHAIN_PROVIDER = Object.freeze({
  id: "rea-native-toolchain",
  name: "REA native toolchain marker search",
  version: "1",
} as const);

export const ELF_DEBUG_LINK_PROVIDER = Object.freeze({
  id: "rea-elf-debug-link",
  name: "REA ELF debug-link parser",
  version: "1",
} as const);

export const ELF_UNWIND_RANGES_PROVIDER = Object.freeze({
  id: "rea-elf-unwind-ranges",
  name: "REA ELF unwind range parser",
  version: "1",
} as const);

export const APPLE_IPS_PROVIDER = Object.freeze({
  id: "rea-apple-ips",
  name: "REA Apple IPS parser",
  version: "1",
} as const);

export const PROVISIONING_PROFILE_PROVIDER = Object.freeze({
  id: "rea-provisioning-profile",
  name: "REA Apple provisioning profile reader",
  version: "1",
} as const);

export const PRIVACY_MANIFEST_PROVIDER = Object.freeze({
  id: "rea-privacy-manifest",
  name: "REA Apple privacy manifest reader",
  version: "1",
} as const);

export const KERNEL_MODULE_PROVIDER = Object.freeze({
  id: "rea-kernel-module",
  name: "REA kernel module parser",
  version: "1",
} as const);

export const ELF_DEPENDENCIES_PROVIDER = Object.freeze({
  id: "rea-elf-dependencies",
  name: "REA ELF dependency parser",
  version: "1",
} as const);

export const NATIVE_INITIALIZERS_PROVIDER = Object.freeze({
  id: "rea-native-initializers",
  name: "REA ELF and Mach-O initializer parser",
  version: "1",
} as const);

export const KERNEL_BUILD_CONFIG_PROVIDER = Object.freeze({
  id: "rea-kernel-build-config",
  name: "REA kernel build config parser",
  version: "1",
} as const);

export const BYTE_ENTROPY_PROVIDER = Object.freeze({
  id: "byte-entropy",
  name: "REA byte entropy",
  version: "1",
} as const);

export const FILE_STRINGS_PROVIDER = Object.freeze({
  id: "file-strings",
  name: "REA file strings",
  version: "1",
} as const);

export const FILE_BYTES_PROVIDER = Object.freeze({
  id: "file-bytes",
  name: "REA file bytes",
  version: "1",
} as const);

export const NATIVE_EXPORTS_PROVIDER = Object.freeze({
  id: "rea-native-exports",
  name: "REA PE/ELF export table reader",
  version: "1",
} as const);

export const MANAGED_WORKFLOW_PROVIDER = {
  id: "rea-dotnet-workflows",
  name: "REA managed-code workflows",
  version: "1",
} as const;

export const APPLE_APPLICATION_PROVIDER = {
  id: "rea-apple-application",
  name: "REA Apple application workflows",
  version: "1",
} as const;

export const ANDROID_APPLICATION_PROVIDER = {
  id: "rea-android-application",
  name: "REA Android application workflows",
  version: "1",
} as const;

export const HARMONY_APPLICATION_PROVIDER = {
  id: "rea-harmony-application",
  name: "REA HarmonyOS application workflows",
  version: "1",
} as const;

export const WEB_SCRIPT_EXPORT_PROVIDER = {
  id: "rea-web-script-export",
  name: "REA captured script export",
  version: "1",
} as const;

export const JAVASCRIPT_APPLICATION_PROVIDER = {
  id: "rea-javascript-application",
  name: "REA JavaScript application analyzer",
  version: "1",
} as const;

export const JAVASCRIPT_RUNTIME_RECONCILIATION_PROVIDER = {
  id: "rea-javascript-runtime-reconciliation",
  name: "REA JavaScript runtime reconciliation",
  version: "1",
} as const;

export const ANALYSIS_VIEW_PROVIDER = {
  id: "rea-analysis-view",
  name: "REA analysis view projection",
  version: "1",
} as const;

export const JAVASCRIPT_APPLICATION_WORKFLOW_PROVIDER = {
  id: "rea-javascript-application-workflows",
  name: "REA JavaScript application workflows",
  version: "1",
} as const;

export const BUNDLE_COMPARISON_PROVIDER = {
  id: "rea-bundle-comparison",
  name: "REA Evidence bundle comparison",
  version: "1",
} as const;

export const CHANGED_BEHAVIOR_PROVIDER = {
  id: "rea-changed-behavior",
  name: "REA changed behavior investigation",
  version: "1",
} as const;

export const CALL_PATH_PROVIDER = {
  id: "rea-call-path",
  name: "REA call path reconstruction",
  version: "1",
} as const;

export const STATIC_RUNTIME_PROVIDER = {
  id: "rea-static-runtime-correlation",
  name: "REA static/runtime correlation",
  version: "1",
} as const;

export const RECONSTRUCTION_PROVIDER = {
  id: "rea-reconstruction-verifier",
  name: "REA reconstruction verifier",
  version: "1",
} as const;

export const CPP_CLASSES_PROVIDER = Object.freeze({
  id: "rea-cpp-classes",
  name: "REA C++ class reader",
  version: "1",
} as const);

export const PE_UNWIND_RANGES_PROVIDER = Object.freeze({
  id: "rea-pe-unwind-ranges",
  name: "REA PE exception-directory parser",
  version: "1",
} as const);

export const MACHO_FUNCTION_STARTS_PROVIDER = Object.freeze({
  id: "rea-macho-function-starts",
  name: "REA Mach-O function-start parser",
  version: "1",
} as const);

export const PE_LOAD_CONFIG_PROVIDER = Object.freeze({
  id: "rea-pe-load-config",
  name: "REA PE TLS/load-config parser",
  version: "1",
} as const);

export const PE_OVERLAY_PROVIDER = Object.freeze({
  id: "rea-pe-overlay",
  name: "REA PE overlay parser",
  version: "1",
} as const);

export const RELEASE_EXPOSURE_PROVIDER = Object.freeze({
  id: "rea-release-exposure",
  name: "REA release exposure audit",
  version: "1",
} as const);

export const BINARY_HARDENING_PROVIDER = Object.freeze({
  id: "rea-binary-hardening",
  name: "REA binary hardening parser",
  version: "1",
} as const);

export const ESP_NVS_PROVIDER = Object.freeze({
  id: "rea-esp-nvs",
  name: "REA ESP-IDF NVS partition decoder",
  version: "1",
} as const);

export const FIRMWARE_ARCHITECTURE_CANDIDATES_PROVIDER = Object.freeze({
  id: "rea-firmware-architecture-candidates",
  name: "REA firmware architecture candidate scanner",
  version: "1",
} as const);

export const FIRMWARE_MMIO_PROVIDER = Object.freeze({
  id: "rea-firmware-mmio",
  name: "REA firmware MMIO access disassembler",
  version: "1",
} as const);

export const FIRMWARE_VECTOR_TABLE_PROVIDER = Object.freeze({
  id: "rea-firmware-vector-table",
  name: "REA firmware vector table decoder",
  version: "1",
} as const);

export const SOLIDITY_SOURCE_MAP_PROVIDER = Object.freeze({
  id: "rea-solidity-source-map",
  name: "REA offline Solidity source mapper",
  version: "1",
} as const);

export const SOLIDITY_METADATA_BINDING_PROVIDER = Object.freeze({
  id: "rea-solidity-metadata",
  name: "REA offline Solidity metadata verifier",
  version: "1",
} as const);

export const SOLIDITY_ABI_PAYLOAD_PROVIDER = Object.freeze({
  id: "rea-solidity-abi-payload",
  name: "REA offline Solidity ABI payload decoder",
  version: "1",
} as const);
