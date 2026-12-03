/** Provider identity for deterministic composed analysis workflows. */
export const REA_WORKFLOW_PROVIDER = {
  id: "rea-workflow",
  name: "REA composed investigation workflow",
  version: "1",
} as const;

/** Provider identity for deterministic artifact inventories. */
export const ARTIFACT_GRAPH_PROVIDER = Object.freeze({
  id: "rea-artifact-graph",
  name: "REA safe artifact graph provider",
  version: "1",
} as const);

/** Provider identity for execution-free managed PE/CLI analysis. */
export const MANAGED_STATIC_PROVIDER = Object.freeze({
  id: "rea-dotnet-static",
  name: "REA managed static analysis provider",
  version: "1",
} as const);

/** Provider identity for portable, execution-free PE resource decoding. */
export const PE_RESOURCES_PROVIDER = Object.freeze({
  id: "rea-pe-resources",
  name: "REA PE resource parser",
  version: "1",
} as const);

/** Provider identity for portable, execution-free PE Authenticode table decoding. */
export const PE_CERTIFICATES_PROVIDER = Object.freeze({
  id: "rea-pe-certificates",
  name: "REA PE certificate parser",
  version: "1",
} as const);

/** Provider identity for portable, execution-free PE import-table decoding. */
export const PE_IMPORTS_PROVIDER = Object.freeze({
  id: "rea-pe-imports",
  name: "REA PE import parser",
  version: "1",
} as const);

/** Provider identity for execution-free UniFFI interface recovery from library exports. */
export const UNIFFI_LIBRARY_PROVIDER = Object.freeze({
  id: "rea-uniffi-library",
  name: "REA UniFFI library reader",
  version: "1",
} as const);

/** Provider identity for portable, execution-free Shell Link decoding. */
export const WINDOWS_SHORTCUT_PROVIDER = Object.freeze({
  id: "rea-windows-shortcut",
  name: "REA Windows shortcut parser",
  version: "1",
} as const);

/** Provider identity for portable, execution-free ELF note-table decoding. */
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

/** Provider identity for portable, execution-free DWARF compile-unit inspection. */
export const DWARF_UNITS_PROVIDER = Object.freeze({
  id: "rea-dwarf-units",
  name: "REA DWARF compile-unit parser",
  version: "1",
} as const);

/** Provider identity for portable, execution-free AutoIt and AutoHotkey payload reading. */
export const AUTOIT_AUTOHOTKEY_PROVIDER = Object.freeze({
  id: "rea-autoit-autohotkey",
  name: "REA AutoIt and AutoHotkey compiled-script reader",
  version: "1",
} as const);

/** Provider identity for portable, execution-free native toolchain marker search. */
export const NATIVE_TOOLCHAIN_PROVIDER = Object.freeze({
  id: "rea-native-toolchain",
  name: "REA native toolchain marker search",
  version: "1",
} as const);

/** Provider identity for portable, execution-free ELF separate-debug linkage. */
export const ELF_DEBUG_LINK_PROVIDER = Object.freeze({
  id: "rea-elf-debug-link",
  name: "REA ELF debug-link parser",
  version: "1",
} as const);

/** Provider identity for portable, execution-free ELF unwind-table decoding. */
export const ELF_UNWIND_RANGES_PROVIDER = Object.freeze({
  id: "rea-elf-unwind-ranges",
  name: "REA ELF unwind range parser",
  version: "1",
} as const);

/** Provider identity for portable, execution-free Apple .ips crash-report decoding. */
export const APPLE_IPS_PROVIDER = Object.freeze({
  id: "rea-apple-ips",
  name: "REA Apple IPS parser",
  version: "1",
} as const);
/** Provider identity for portable, execution-free Linux kernel-module metadata. */
export const KERNEL_MODULE_PROVIDER = Object.freeze({
  id: "rea-kernel-module",
  name: "REA kernel module parser",
  version: "1",
} as const);

/** Provider identity for portable, execution-free ELF dynamic-dependency inventories. */
export const ELF_DEPENDENCIES_PROVIDER = Object.freeze({
  id: "rea-elf-dependencies",
  name: "REA ELF dependency parser",
  version: "1",
} as const);

/** Provider identity for portable, execution-free ELF and Mach-O initializer and finalizer tables. */
export const NATIVE_INITIALIZERS_PROVIDER = Object.freeze({
  id: "rea-native-initializers",
  name: "REA ELF and Mach-O initializer parser",
  version: "1",
} as const);

/** Provider identity for portable, execution-free Linux kernel banner and IKCONFIG decoding. */
export const KERNEL_BUILD_CONFIG_PROVIDER = Object.freeze({
  id: "rea-kernel-build-config",
  name: "REA kernel build config parser",
  version: "1",
} as const);

/** Provider identity for execution-free Shannon byte-entropy profiling. */
export const BYTE_ENTROPY_PROVIDER = Object.freeze({
  id: "byte-entropy",
  name: "REA byte entropy",
  version: "1",
} as const);

/** Provider identity for execution-free printable-string listing of any local file. */
export const FILE_STRINGS_PROVIDER = Object.freeze({
  id: "file-strings",
  name: "REA file strings",
  version: "1",
} as const);

/** Provider identity for portable, execution-free PE and ELF export tables. */
export const NATIVE_EXPORTS_PROVIDER = Object.freeze({
  id: "rea-native-exports",
  name: "REA PE/ELF export table reader",
  version: "1",
} as const);

/** Provider identity for deterministic managed-code comparison workflows. */
export const MANAGED_WORKFLOW_PROVIDER = {
  id: "rea-dotnet-workflows",
  name: "REA managed-code workflows",
  version: "1",
} as const;

/** Provider identity for deterministic Apple application projections. */
export const APPLE_APPLICATION_PROVIDER = {
  id: "rea-apple-application",
  name: "REA Apple application workflows",
  version: "1",
} as const;

/** Provider identity for deterministic Android application projections. */
export const ANDROID_APPLICATION_PROVIDER = {
  id: "rea-android-application",
  name: "REA Android application workflows",
  version: "1",
} as const;

/** Provider identity for deterministic HarmonyOS application projections. */
export const HARMONY_APPLICATION_PROVIDER = {
  id: "rea-harmony-application",
  name: "REA HarmonyOS application workflows",
  version: "1",
} as const;

/** Provider identity for verified publication of retained website scripts. */
export const WEB_SCRIPT_EXPORT_PROVIDER = {
  id: "rea-web-script-export",
  name: "REA captured script export",
  version: "1",
} as const;

/** Provider identity for deterministic static JavaScript application analysis. */
export const JAVASCRIPT_APPLICATION_PROVIDER = {
  id: "rea-javascript-application",
  name: "REA JavaScript application analyzer",
  version: "1",
} as const;

/** Provider identity for static/passive-runtime JavaScript reconciliation. */
export const JAVASCRIPT_RUNTIME_RECONCILIATION_PROVIDER = {
  id: "rea-javascript-runtime-reconciliation",
  name: "REA JavaScript runtime reconciliation",
  version: "1",
} as const;

/** Provider identity for selected views of retained analysis Evidence. */
export const ANALYSIS_VIEW_PROVIDER = {
  id: "rea-analysis-view",
  name: "REA analysis view projection",
  version: "1",
} as const;

/** Provider identity for graph-native feature tracing and version comparison. */
export const JAVASCRIPT_APPLICATION_WORKFLOW_PROVIDER = {
  id: "rea-javascript-application-workflows",
  name: "REA JavaScript application workflows",
  version: "1",
} as const;

/** Provider identity for deterministic Evidence bundle comparisons. */
export const BUNDLE_COMPARISON_PROVIDER = {
  id: "rea-bundle-comparison",
  name: "REA Evidence bundle comparison",
  version: "1",
} as const;

/** Provider identity for comparison-Evidence behavior aggregation. */
export const CHANGED_BEHAVIOR_PROVIDER = {
  id: "rea-changed-behavior",
  name: "REA changed behavior investigation",
  version: "1",
} as const;

/** Provider identity for Evidence-backed call-path reconstruction. */
export const CALL_PATH_PROVIDER = {
  id: "rea-call-path",
  name: "REA call path reconstruction",
  version: "1",
} as const;

/** Provider identity for explicit static/runtime hypothesis correlation. */
export const STATIC_RUNTIME_PROVIDER = {
  id: "rea-static-runtime-correlation",
  name: "REA static/runtime correlation",
  version: "1",
} as const;

/** Provider identity for finite reconstruction specification verification. */
export const RECONSTRUCTION_PROVIDER = {
  id: "rea-reconstruction-verifier",
  name: "REA reconstruction verifier",
  version: "1",
} as const;

export const PE_UNWIND_RANGES_PROVIDER = Object.freeze({
  id: "rea-pe-unwind-ranges",
  name: "REA PE x64 exception-directory parser",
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

/** Provider identity for bytes appended after a PE image. */
export const PE_OVERLAY_PROVIDER = Object.freeze({
  id: "rea-pe-overlay",
  name: "REA PE overlay parser",
  version: "1",
} as const);

/** Provider identity for the read-only release exposure audit. */
export const RELEASE_EXPOSURE_PROVIDER = Object.freeze({
  id: "rea-release-exposure",
  name: "REA release exposure audit",
  version: "1",
} as const);

/** Provider identity for portable ELF, PE, and Mach-O hardening inspection. */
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

/** Provider identity for portable firmware CPU, endianness, and load-base candidate inspection. */
export const FIRMWARE_ARCHITECTURE_CANDIDATES_PROVIDER = Object.freeze({
  id: "rea-firmware-architecture-candidates",
  name: "REA firmware architecture candidate scanner",
  version: "1",
} as const);

/** Provider identity for portable literal-pool and split-immediate firmware MMIO disassembly. */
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
