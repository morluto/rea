/**
 * Operations whose omitted `detail` delivers complete Evidence when it fits
 * the agent budget and a retained summary when it does not. A contract test
 * keeps this list equal to the contracts that declare that delivery.
 */
export const AGENT_BUDGET_OPERATIONS = [
  "analyze_javascript_application",
  "analyze_web_bundle",
  "batch_decompile",
  "capture_browser_scenario",
  "decode_android_resources",
  "decode_interface_builder",
  "extract_artifact",
  "frida_session_status",
  "gdb_console",
  "get_call_graph",
  "inspect_android_class",
  "inspect_android_method",
  "inspect_android_package",
  "inspect_artifact",
  "inspect_binary_layout",
  "inspect_byte_entropy",
  "inspect_dart_aot",
  "inspect_deb_package",
  "inspect_devicetree",
  "inspect_elf_dependencies",
  "inspect_erlang_beam",
  "inspect_esp_nvs",
  "inspect_evm_interface",
  "inspect_evtx_archive",
  "inspect_firmware_vector_table",
  "inspect_go_binary",
  "inspect_labview_artifact",
  "inspect_macho",
  "inspect_managed_artifact",
  "inspect_managed_members",
  "inspect_native_exports",
  "inspect_native_load_image",
  "inspect_nuget_nupkg",
  "inspect_oci_image_layout",
  "inspect_pcap_capture",
  "inspect_python_pyc",
  "inspect_rust_binary",
  "inspect_sqlite_database",
  "inspect_vsix_package",
  "inspect_wasm_artifact",
  "inspect_web_network_capture",
  "inspect_web_page",
  "inspect_with_objdump",
  "list_names",
  "list_procedures",
  "list_strings",
  "observe_web_execution",
  "procedure_address",
  "procedure_callees",
  "procedure_callers",
  "procedure_pseudo_code",
  "procedure_references",
  "resolve_containing_procedure",
  "search_procedures",
  "search_strings",
  "trace_android_references",
  "trace_feature",
  "trace_web_source_location",
  "xrefs",
] as const;

const AGENT_BUDGET_OPERATION_NAMES: ReadonlySet<string> = new Set(
  AGENT_BUDGET_OPERATIONS,
);

/** Whether this operation's omitted `detail` is decided by the agent result budget. */
export const isAgentBudgetOperation = (name: string): boolean =>
  AGENT_BUDGET_OPERATION_NAMES.has(name);
