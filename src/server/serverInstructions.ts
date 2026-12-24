import { TOOL_FAMILY_IDS } from "../contracts/toolFamilyIds.js";
import { UNTRUSTED_CONTENT_INSTRUCTIONS } from "./toolResultEncoding.js";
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

const familyScopeInstructions = (
  hasSession: boolean,
  families: ReadonlySet<string> | undefined,
): string => {
  if (families === undefined || families.size === TOOL_FAMILY_IDS.length)
    return "";
  return `REA_MCP_TOOL_FAMILIES=${[...families].join(",")} limits this catalog.${hasSession ? NATIVE_WORKFLOW_FAMILIES : ""} If needed, ask the user to add families from the [workflow guide](https://github.com/morluto/rea/blob/main/docs/reference/mcp-contracts.md#choosing-families-for-common-workflows) and restart REA. `;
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
  return `${familyScopeInstructions(hasSession, families)}${introduction} ${EVIDENCE_INTERPRETATION_INSTRUCTIONS} ${recovery} ${UNTRUSTED_CONTENT_INSTRUCTIONS}`;
};
