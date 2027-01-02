import {
  isNativeInventoryOperation,
  isNativeObservationOperation,
} from "../domain/native/nativeOperations.js";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/server";
import { ToolResultDelivery } from "./ToolResultDelivery.js";
import { retainedEvidencePagingCall } from "./retainedEvidenceResource.js";
import { analysisViewParentOf } from "../application/analysisView/AnalysisViewEvidence.js";
import { summarizeOverBudgetEvidenceCooperatively } from "../application/analysisView/AnalysisViewService.js";
import { firstNativeFeatureTraceView } from "../domain/analysisView/nativeFeatureTraceView.js";
import { AGENT_RESULT_BUDGET_ENVIRONMENT } from "../domain/agentResultBudget.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "../domain/analysisView/analysisViewErrors.js";
import { inspectAnalysisViewInputSchema } from "../domain/analysisView/analysisViewRequest.js";
import { smallerProcedureSelection } from "../domain/analysisView/nativeInventoryView.js";
import { smallerBatchDecompileSelection } from "../domain/analysisView/batchDecompileView.js";
import type { Evidence } from "../domain/evidence.js";
import { ownedJsonValueSchema, type JsonValue } from "../domain/jsonValue.js";

export const createToolResultDelivery = (
  maximumResponseBytes: number | undefined,
  environment: Readonly<Record<string, string | undefined>> = {},
  channel: "mcp" | "local" = "mcp",
): ToolResultDelivery =>
  new ToolResultDelivery(
    maximumResponseBytes ?? STDIO_DEFAULT_MAX_BUFFER_SIZE,
    {
      nativeContinuation: retainedEvidenceContinuation,
      channel,
      agentBudgetSeed: environment[AGENT_RESULT_BUDGET_ENVIRONMENT],
      summarizeEvidence: summarizeOverBudgetEvidenceCooperatively,
    },
  );

const smallerPage = (
  selected: JsonValue | undefined,
): JsonValue | null | undefined => {
  if (
    typeof selected !== "object" ||
    selected === null ||
    Array.isArray(selected) ||
    typeof selected.limit !== "number"
  )
    return undefined;
  return selected.limit > 1
    ? { ...selected, limit: Math.floor(selected.limit / 2) }
    : null;
};

const continuationOf = (
  source: JsonValue,
  view: unknown,
): Readonly<Record<string, JsonValue>> => {
  const input = inspectAnalysisViewInputSchema.safeParse({ source, view });
  if (!input.success) return {};
  return {
    continuation: {
      name: INSPECT_ANALYSIS_VIEW_OPERATION,
      arguments: ownedJsonValueSchema.parse(input.data),
    },
  };
};

const retainedEvidenceContinuation = (
  evidence: Evidence,
  selected?: JsonValue,
  viewSource?: JsonValue,
): Readonly<Record<string, JsonValue>> => {
  const aliases = smallerProcedureSelection(
    evidence.operation,
    evidence.normalized_result,
  );
  if (evidence.operation === INSPECT_ANALYSIS_VIEW_OPERATION) {
    const view =
      aliases ?? smallerBatchDecompileSelection(evidence.normalized_result);
    return view === undefined || viewSource === undefined
      ? {}
      : continuationOf(viewSource, view);
  }
  const smaller = smallerPage(selected);
  if (smaller === null) return {};
  const view = smaller ?? aliases ?? ownerFirstPage(evidence);
  if (view === undefined) return {};
  const continuation = continuationOf(
    { kind: "retained-evidence", evidence_id: evidence.evidence_id },
    view,
  );
  if (
    evidence.operation !== "trace_feature" ||
    continuation.continuation === undefined
  )
    return continuation;
  const paging = retainedEvidencePagingCall(evidence.evidence_id);
  return {
    ...continuation,
    fallback_continuation: {
      name: paging.operation,
      arguments: paging.arguments,
    },
  };
};

const firstPage = (kind: string, collection?: string): JsonValue => ({
  kind,
  ...(collection === undefined ? {} : { collection }),
  offset: 0,
  limit: 64,
});

const ownerFirstPage = (evidence: Evidence): JsonValue | undefined => {
  switch (evidence.operation) {
    case "trace_web_source_location":
      return { kind: "source-location", collection: "matches", offset: 0 };
    case "analyze_function":
    case "procedure_pseudo_code":
      return { kind: "native", facet: "pseudocode", offset: 0 };
    case "inspect_native_instruction":
      return firstPage("native-instruction-references", "incoming_references");
    case "trace_feature":
      return firstNativeFeatureTraceView(analysisViewParentOf(evidence));
    case "trace_application_feature":
      return firstPage("feature-trace", "paths");
    case "batch_decompile":
      return firstPage("batch-decompile", "items");
    case "inspect_esp_nvs":
      return firstPage("esp-nvs", "entries");
    case "inspect_evm_instructions":
      return firstPage("evm-instructions", "blocks");
    case "inspect_firmware_mmio":
      return firstPage("firmware-mmio", "accesses");
    case "inspect_firmware_vector_table": {
      const { architecture } =
        (evidence.normalized_result as { architecture?: unknown } | null) ?? {};
      const kind = "firmware-vector-table";
      switch (architecture) {
        case "riscv":
          return firstPage(kind, "riscv_slots");
        case "arm-a-r":
          return firstPage(kind, "arm_ar_slots");
        case "avr":
          return firstPage(kind, "avr_slots");
        case "m68k":
          return firstPage(kind, "m68k_entries");
        default:
          return firstPage(kind, "arm_entries");
      }
    }
    case "inspect_labview_artifact":
      return firstPage("labview-artifact", "blocks");
    default:
      if (isNativeInventoryOperation(evidence.operation))
        return firstPage("native-inventory");
      if (isNativeObservationOperation(evidence.operation))
        return firstPage("native-observation");
      return undefined;
  }
};
