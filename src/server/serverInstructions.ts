import { UNTRUSTED_CONTENT_INSTRUCTIONS } from "./toolResultEncoding.js";
import { RETAINED_EVIDENCE_URI_TEMPLATE } from "./retainedEvidenceResource.js";
import { recoveryInstructions } from "./recoveryInstructions.js";

const TARGET_FREE_INSTRUCTIONS =
  "REA provides reverse-engineering tools for local artifacts, native binaries, managed code, browser pages, and runtimes. Use the tool that directly answers the question; discover targets or inspect inventory only when needed. Tool results include inline Evidence and report their coverage and limitations.";

const SESSION_LIFECYCLE_INSTRUCTIONS =
  "An opened target persists across turns. When finished, export needed Evidence and call close_binary; its snapshot_path can retain analysis.";

const ACTIVE_TARGET_INSTRUCTIONS =
  "REA analyzes the active reverse-engineering target. Use the analysis tool that answers the question directly. Search or list symbols when discovery is needed.";

const FUNCTION_DOSSIER_INSTRUCTIONS =
  "analyze_function provides a function dossier, and focused procedure tools return individual facets.";

const EVIDENCE_INTERPRETATION_INSTRUCTIONS =
  "Preserve caller-selected paths and returned IDs; do not rebase REA host paths onto the client workspace. An unresolved lookup or exhausted page with partial source coverage does not establish target absence.";

const NATIVE_WORKFLOW_FAMILIES =
  " Native options include session (open binaries), enhanced (function analysis, value tracing), application (result pages) and direct (search, pseudocode).";

const SCOPED_RECORD_WARNING =
  " This scope cannot list Unknowns or export an Evidence bundle. If you need either, ask the user to include session before starting work. Restarting loses unsaved Evidence and Unknown history.";

const summaryReaderInstructions = (
  advertisesTool: (tool: string) => boolean,
): string => {
  if (advertisesTool("inspect_analysis_view")) return "";
  const reader = advertisesTool("get_evidence_bundle")
    ? "get_evidence_bundle using detail=records and filters.evidence_id=normalized_result.parent_evidence_id"
    : `resources/read at ${RETAINED_EVIDENCE_URI_TEMPLATE} using normalized_result.parent_evidence_id`;
  return ` Request the summary parent via ${reader}. If the client may truncate records, ask to include views for paging before analysis.`;
};

const familyScopeInstructions = (
  hasSession: boolean,
  families: ReadonlySet<string> | undefined,
  advertisesTool: (tool: string) => boolean,
): string => {
  if (families === undefined) return "";
  const recordWarning =
    hasSession &&
    !advertisesTool("list_unknowns") &&
    !advertisesTool("export_evidence_bundle")
      ? SCOPED_RECORD_WARNING
      : "";
  return `REA_MCP_TOOL_FAMILIES=${[...families].join(",")} limits this catalog.${hasSession ? NATIVE_WORKFLOW_FAMILIES : ""}${recordWarning}${hasSession ? summaryReaderInstructions(advertisesTool) : ""} If needed, ask the user to add families from the [workflow guide](https://github.com/morluto/rea/blob/main/docs/reference/mcp-contracts.md#choosing-families-for-common-workflows) and restart REA. `;
};

export const serverInstructions = (
  hasSession: boolean,
  families: ReadonlySet<string> | undefined,
  advertisesTool: (tool: string) => boolean,
): string => {
  const guidance = (tool: string, text: string): string =>
    advertisesTool(tool) ? ` ${text}` : "";
  const recovery = recoveryInstructions(
    advertisesTool("update_analysis_settings"),
  );
  const introduction = hasSession
    ? TARGET_FREE_INSTRUCTIONS +
      guidance("close_binary", SESSION_LIFECYCLE_INSTRUCTIONS)
    : ACTIVE_TARGET_INSTRUCTIONS +
      guidance("analyze_function", FUNCTION_DOSSIER_INSTRUCTIONS);
  return `${familyScopeInstructions(hasSession, families, advertisesTool)}${introduction} ${EVIDENCE_INTERPRETATION_INSTRUCTIONS} ${recovery} ${UNTRUSTED_CONTENT_INSTRUCTIONS}`;
};
