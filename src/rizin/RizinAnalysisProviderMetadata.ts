import type { ProviderIdentity } from "../ports/AnalysisProvider.js";

export const RIZIN_ANALYSIS_PROVIDER_IDENTITY: ProviderIdentity = {
  id: "rizin",
  name: "Rizin",
  version: null,
};

export const RIZIN_ANALYSIS_OPERATIONS = [
  "read_binary_inventory_summary",
  "inspect_native_load_image",
  "read_bytes",
  "search_bytes",
  "search_instructions",
  "address_to_file_offset",
  "address_name",
  "list_documents",
  "list_names",
  "list_procedures",
  "list_segments",
  "list_strings",
  "procedure_address",
  "resolve_containing_procedure",
  "search_procedures",
  "search_strings",
  "set_address_name",
  "set_addresses_names",
  "annotate_native_function",
  "define_native_data_types",
  "inspect_native_data_type",
  "inspect_native_instruction",
  "resolve_native_call_targets",
  "analyze_function",
  "procedure_assembly",
  "procedure_callees",
  "procedure_callers",
  "procedure_info",
  "procedure_pseudo_code",
  "read_function_instructions",
  "procedure_references",
  "xrefs",
] as const;

export type RizinAnalysisOperation = (typeof RIZIN_ANALYSIS_OPERATIONS)[number];

export const RIZIN_MUTATING_OPERATIONS: ReadonlySet<string> = new Set([
  "annotate_native_function",
  "define_native_data_types",
  "set_address_name",
  "set_addresses_names",
]);
