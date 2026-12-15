import {
  NATIVE_INVENTORY_OPERATIONS,
  NATIVE_OBSERVATION_OPERATIONS,
} from "../native/nativeOperations.js";

/**
 * Evidence a parent must carry before `inspect_analysis_view` projects it:
 * `analysis` requires the analysis Evidence predicate, `function-matching`
 * the function-matching predicate, and `any` accepts the parent's own.
 */
export type RetainedViewParentEvidence =
  | "analysis"
  | "function-matching"
  | "any";

/** How one parent operation's retained Evidence is read and delivered. */
interface RetainedViewOperation {
  readonly parentEvidence: RetainedViewParentEvidence;
  /**
   * Whether an omitted `detail` delivers complete Evidence when it fits the
   * agent result budget and the retained summary when it does not. Otherwise
   * the contract's own `detail` default decides. A contract test keeps this
   * equal to the contracts that declare budgeted delivery.
   */
  readonly agentBudget: boolean;
  /** Omitted detail selects a summary unless the caller supplies one of these bounds. */
  readonly summaryUnlessBoundedBy?: readonly string[];
}

const AGENT_BUDGET = { parentEvidence: "any", agentBudget: true } as const;
const CONTRACT_DETAIL = { parentEvidence: "any", agentBudget: false } as const;
const ANALYSIS_AGENT_BUDGET = {
  parentEvidence: "analysis",
  agentBudget: true,
} as const;
const ANALYSIS_CONTRACT_DETAIL = {
  parentEvidence: "analysis",
  agentBudget: false,
} as const;

/** The same value for each operation of one family. */
export const eachOf = <const Operation extends string, const Value>(
  operations: readonly Operation[],
  value: Value,
): Record<Operation, Value> =>
  Object.fromEntries(
    operations.map((operation) => [operation, value]),
  ) as Record<Operation, Value>;

/**
 * Every parent operation with retained views, declared once. The projector
 * table in `analysisView.ts` and the summary schema table in
 * `retainedSummaryViewResults.ts` must name exactly these operations, and
 * the agent result budget applies to the operations marked `agentBudget`.
 */
export const RETAINED_VIEW_OPERATIONS = {
  ...eachOf(NATIVE_OBSERVATION_OPERATIONS, ANALYSIS_AGENT_BUDGET),
  ...eachOf(NATIVE_INVENTORY_OPERATIONS, ANALYSIS_AGENT_BUDGET),
  inspect_byte_entropy: AGENT_BUDGET,
  inspect_file_strings: AGENT_BUDGET,
  inspect_binary_layout: AGENT_BUDGET,
  analyze_javascript_application: AGENT_BUDGET,
  analyze_function: ANALYSIS_CONTRACT_DETAIL,
  inspect_web_network_capture: AGENT_BUDGET,
  inspect_pcap_capture: AGENT_BUDGET,
  inspect_evtx_archive: AGENT_BUDGET,
  procedure_pseudo_code: ANALYSIS_AGENT_BUDGET,
  read_bytes: ANALYSIS_AGENT_BUDGET,
  inspect_native_instruction: ANALYSIS_CONTRACT_DETAIL,
  trace_feature: ANALYSIS_AGENT_BUDGET,
  trace_call_path: {
    ...ANALYSIS_AGENT_BUDGET,
    summaryUnlessBoundedBy: ["max_depth", "max_nodes"],
  },
  procedure_references: ANALYSIS_AGENT_BUDGET,
  trace_native_values: CONTRACT_DETAIL,
  inspect_erlang_beam: AGENT_BUDGET,
  inspect_devicetree: AGENT_BUDGET,
  inspect_esp_nvs: AGENT_BUDGET,
  inspect_firmware_mmio: AGENT_BUDGET,
  inspect_firmware_vector_table: AGENT_BUDGET,
  inspect_labview_artifact: AGENT_BUDGET,
  inspect_uefi_firmware: CONTRACT_DETAIL,
  extract_uefi_firmware: CONTRACT_DETAIL,
  inspect_native_exports: AGENT_BUDGET,
  inspect_pe_imports: AGENT_BUDGET,
  inspect_pe_resources: AGENT_BUDGET,
  inspect_elf_dependencies: AGENT_BUDGET,
  inspect_native_load_image: AGENT_BUDGET,
  inspect_python_pyc: AGENT_BUDGET,
  inspect_deb_package: AGENT_BUDGET,
  inspect_sqlite_database: AGENT_BUDGET,
  inspect_nuget_nupkg: AGENT_BUDGET,
  inspect_vsix_package: AGENT_BUDGET,
  inspect_baml: AGENT_BUDGET,
  inspect_uniffi_library: AGENT_BUDGET,
  recover_protobuf_descriptors: AGENT_BUDGET,
  inventory_managed_features: AGENT_BUDGET,
  inspect_oci_image_layout: AGENT_BUDGET,
  frida_session_status: AGENT_BUDGET,
  gdb_console: AGENT_BUDGET,
  inspect_with_objdump: AGENT_BUDGET,
  inspect_go_binary: AGENT_BUDGET,
  inspect_rust_binary: AGENT_BUDGET,
  inspect_desktop_application: CONTRACT_DETAIL,
  inspect_wasm_artifact: AGENT_BUDGET,
  inspect_macho: AGENT_BUDGET,
  decode_interface_builder: AGENT_BUDGET,
  inspect_evm_interface: AGENT_BUDGET,
  inspect_managed_artifact: AGENT_BUDGET,
  inspect_managed_members: AGENT_BUDGET,
  inspect_android_package: AGENT_BUDGET,
  inspect_android_class: AGENT_BUDGET,
  inspect_android_method: AGENT_BUDGET,
  inspect_android_jni_bindings: CONTRACT_DETAIL,
  capture_browser_scenario: AGENT_BUDGET,
  inspect_dart_aot: AGENT_BUDGET,
  inspect_il2cpp_metadata: CONTRACT_DETAIL,
  inspect_apk_signature: CONTRACT_DETAIL,
  inspect_model_artifact: CONTRACT_DETAIL,
  inspect_gpu_code_objects: CONTRACT_DETAIL,
  match_native_functions: {
    parentEvidence: "function-matching",
    agentBudget: false,
  },
  cluster_artifacts: AGENT_BUDGET,
  compare_source_to_bundle: CONTRACT_DETAIL,
  inspect_api_contract: CONTRACT_DETAIL,
  inspect_playwright_trace: CONTRACT_DETAIL,
  compare_static_and_observed_endpoints: CONTRACT_DETAIL,
  trace_application_feature: CONTRACT_DETAIL,
  batch_decompile: ANALYSIS_AGENT_BUDGET,
  inspect_artifact: AGENT_BUDGET,
  inventory_artifact: CONTRACT_DETAIL,
  analyze_web_bundle: AGENT_BUDGET,
  inspect_web_page: AGENT_BUDGET,
  observe_web_execution: AGENT_BUDGET,
  decode_android_resources: AGENT_BUDGET,
  trace_android_references: AGENT_BUDGET,
  extract_artifact: AGENT_BUDGET,
  trace_web_source_location: AGENT_BUDGET,
} as const satisfies Record<string, RetainedViewOperation>;

export type RetainedViewOperationName = keyof typeof RETAINED_VIEW_OPERATIONS;

export const isRetainedViewOperation = (
  operation: string,
): operation is RetainedViewOperationName =>
  Object.hasOwn(RETAINED_VIEW_OPERATIONS, operation);

type AgentBudgetOperation = {
  [
    Operation in RetainedViewOperationName
  ]: (typeof RETAINED_VIEW_OPERATIONS)[Operation]["agentBudget"] extends true
    ? Operation
    : never;
}[RetainedViewOperationName];

/** Operations whose omitted `detail` is decided by the agent result budget. */
export const AGENT_BUDGET_OPERATIONS: readonly AgentBudgetOperation[] =
  Object.entries(RETAINED_VIEW_OPERATIONS)
    .flatMap(([operation, descriptor]) =>
      descriptor.agentBudget ? [operation as AgentBudgetOperation] : [],
    )
    .sort();

const AGENT_BUDGET_OPERATION_NAMES: ReadonlySet<string> = new Set(
  AGENT_BUDGET_OPERATIONS,
);

/** Whether this operation's omitted `detail` is decided by the agent result budget. */
export const isAgentBudgetOperation = (name: string): boolean =>
  AGENT_BUDGET_OPERATION_NAMES.has(name);

/** Default delivery is an operation fact, independent of adapter or result size. */
export const defaultsToRetainedSummary = (
  operation: string,
  input: unknown,
  detail: unknown,
): boolean => {
  if (detail !== undefined || !isRetainedViewOperation(operation)) return false;
  const descriptor = RETAINED_VIEW_OPERATIONS[operation];
  if (!("summaryUnlessBoundedBy" in descriptor)) return false;
  if (typeof input !== "object" || input === null) return false;
  return descriptor.summaryUnlessBoundedBy.every(
    (key) => !(key in input) || Reflect.get(input, key) === undefined,
  );
};
