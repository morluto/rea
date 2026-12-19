export interface AnalysisSettingValues {
  readonly "asar.max_header_bytes": number;
  readonly "asar.max_listing_bytes": number;
  readonly "artifact.member_count": number;
  readonly "ghidra.value_flow_max_operations": number;
  readonly "ghidra.value_flow_max_inputs_per_operation": number;
  readonly "ghidra.value_flow_max_edges": number;
  readonly "ghidra.instruction_search_max_instructions": number;
  readonly "ghidra.startup_timeout_ms": number;
  readonly "hopper.startup_timeout_ms": number;
  readonly "ghidra.decompile_timeout_seconds": number | null;
  readonly "ghidra.decompile_max_payload_mib": number | null;
  readonly "jadx.operation_timeout_ms": number;
  readonly "regex.matching_deadline_ms": number;
  readonly "regex.worker_heap_request_mib": number;
  readonly "capture.decoder_old_generation_mib": number;
  readonly "capture.packet_json_expansion_bytes": number;
  readonly "javascript.analysis_timeout_ms": number;
  readonly "javascript.max_heap_mb": number;
  readonly "javascript.member_mutation_alias_states": number;
  readonly "wasm.command_timeout_ms": number;
  readonly "yara.command_timeout_ms": number;
  readonly "yara.max_output_bytes": number;
  readonly "yara.max_matches": number;
  readonly "capa.command_timeout_ms": number;
  readonly "capa.max_output_bytes": number;
  readonly "capa.max_matches_per_rule": number;
  readonly "native.matching_representation_bytes": number;
  readonly "bridge.max_request_bytes": number;
  readonly "bridge.max_reply_bytes": number;
  readonly "browser.timeline_retained_bytes": number;
  readonly "debugger.command_deadline_ms": number;
  readonly "debugger.max_command_output_bytes": number;
  readonly "hopper.caller_scan_budget_ms": number;
  readonly "jeb.mcp_timeout_ms": number;
  readonly "kuna.project_timeout_ms": number;
  readonly "kuna.function_timeout_ms": number;
  readonly "pwntools.max_input_bytes": number;
  readonly "producer.output_bytes": number;
  readonly "windows.change_time_drift_ms": number;
  readonly "windows.change_time_settle_poll_ms": number;
  readonly "windows.change_time_settle_max_polls": number;
  readonly "zstd.max_frames": number;
  readonly "delivery.agent_result_budget_bytes": number;
  readonly "delivery.cli_retained_evidence_bytes": number;
}
export type AnalysisSettingId = keyof AnalysisSettingValues;
export interface AnalysisSettingsSnapshot {
  readonly revision: number;
  readonly overrides: Readonly<Partial<AnalysisSettingValues>>;
}
export type AnalysisSettingsReader = () => AnalysisSettingsSnapshot;

export type AnalysisSettingUpdateMode = "runtime" | "restart";

export interface AnalysisSettingLimit {
  readonly setting: AnalysisSettingId;
  readonly effective_value: number | null;
  readonly unit: "bytes" | "ms" | "seconds" | "MiB" | "count";
  readonly minimum: number;
  readonly maximum: number;
  readonly source?: "default" | "setting" | "runtime" | "request";
  readonly applies_at: "next_operation" | "next_worker" | "next_startup";
  readonly agent_editable: true;
  readonly scope: "rea-runtime";
  readonly update_mode: AnalysisSettingUpdateMode | "parameter";
  readonly pending_restart: false;
  readonly required_value?: number;
  readonly parameter?: string;
}

export interface AnalysisInvocationSettingLimit extends Omit<
  AnalysisSettingLimit,
  "applies_at" | "scope"
> {
  readonly applies_at: "next_invocation";
  readonly scope: "rea-invocation";
  readonly environment?: string;
}

export type AnalysisControlLimit = {
  readonly effective_value: number;
  readonly unit: AnalysisSettingLimit["unit"];
  readonly minimum: number;
  readonly maximum: number;
  readonly default_value: number;
} & (
  | {
      readonly control_kind: "parameter";
      readonly parameter: string;
      readonly applies_at: "next_call";
      readonly required_value?: number;
    }
  | {
      readonly control_kind: "environment";
      readonly environment: string;
      readonly applies_at: "next_startup" | "next_invocation";
    }
);

export type AnalysisParameterLimit = Extract<
  AnalysisControlLimit,
  { readonly control_kind: "parameter" }
>;

export type AnalysisLimit = AnalysisSettingLimit | AnalysisControlLimit;
