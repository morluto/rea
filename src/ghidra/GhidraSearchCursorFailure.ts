import type { AnalysisErrorOptions } from "../domain/analysisErrorBase.js";
import { AnalysisInputError } from "../domain/analysisErrorCore.js";

/**
 * Bridge codes for a schema-valid search cursor whose one-way binding does
 * not match this search. Each digest covers the listed components. It does
 * not say which of those differs, so callers must not treat the refusal as
 * proof that the project or target changed.
 */
const CURSOR_BINDINGS = {
  type_reference_cursor_mismatch: {
    operation: "find_native_type_references",
    boundTo: [
      "target",
      "analysis_profile",
      "provider",
      "query",
      "decompilation_controls",
      "observed_result",
    ],
    remediation:
      "Restart the query without cursor after analysis or annotation updates change its observations. Keep the same target bytes, analysis profile, provider, type, field, procedure, discovery and decompilation controls while paging. Do not repeat the unchanged cursor.",
  },
  byte_search_cursor_mismatch: {
    operation: "search_bytes",
    boundTo: [
      "target",
      "analysis_profile",
      "pattern",
      "mask",
      "bounds",
      "document",
    ],
    remediation:
      "Select the original target, analysis profile or Ghidra project, pattern, mask, bounds, and document. When a saved project was used, start REA with the same REA_GHIDRA_PROJECT_PATH and REA_GHIDRA_PROGRAM_NAME. Or start a new search without the cursor. Do not repeat the unchanged call.",
  },
  instruction_search_cursor_mismatch: {
    operation: "search_instructions",
    boundTo: ["target", "analysis_profile", "query", "scope", "document"],
    remediation:
      "Select the original target, analysis profile or Ghidra project, query (mnemonic, operand, scalar, scalar_mask, mode and case_sensitive), scope (procedure, start and end), and document. When a saved project was used, start REA with the same REA_GHIDRA_PROJECT_PATH and REA_GHIDRA_PROGRAM_NAME. Or start a new search without the cursor. Do not repeat the unchanged call.",
  },
} as const;

type CursorMismatchCode = keyof typeof CURSOR_BINDINGS;

const binding = (
  operation: string,
  code: string | undefined,
): (typeof CURSOR_BINDINGS)[CursorMismatchCode] | undefined => {
  if (code === undefined || !Object.hasOwn(CURSOR_BINDINGS, code))
    return undefined;
  const selected = CURSOR_BINDINGS[code as CursorMismatchCode];
  return selected.operation === operation ? selected : undefined;
};

/** True when the bridge rejected a cursor for a different bound context. */
export const isGhidraSearchCursorMismatch = (
  code: string | undefined,
): boolean => code !== undefined && Object.hasOwn(CURSOR_BINDINGS, code);

/** True when `code` is the cursor mismatch of this search operation. */
export const isGhidraSearchCursorMismatchFor = (
  operation: string,
  code: string | undefined,
): boolean => binding(operation, code) !== undefined;

/**
 * Report the binding mismatch as the headline. The request satisfied its
 * contract, so the projection omits schema-repair recovery and attributes
 * the issue to the cursor. The differing component stays unknown.
 */
export const ghidraSearchCursorMismatch = (
  operation: string,
  reason: string,
  options: AnalysisErrorOptions,
  code: string = "byte_search_cursor_mismatch",
): AnalysisInputError => {
  const selected =
    binding(operation, code) ?? CURSOR_BINDINGS.byte_search_cursor_mismatch;
  return new AnalysisInputError(
    operation,
    {
      ...options,
      userMessage: `${reason.trim().replace(/\.$/u, "")}.`,
      remediationAction: selected.remediation,
      conformsToInputContract: true,
    },
    [
      {
        path: ["cursor"],
        reason: "invalid_value",
        message: reason,
        observed: {
          differing_component: "unknown",
          bound_to: [...selected.boundTo],
        },
      },
    ],
  );
};
