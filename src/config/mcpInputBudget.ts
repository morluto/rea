import type { AnalysisControlLimit } from "../domain/analysisSettings.js";
import { positiveDecimalIntegerSchema } from "../domain/positiveDecimalInteger.js";
import { defaultedNumberSettingParser } from "./optionalSetting.js";

/** Per-call MCP admission policy, not a byte or heap-size guarantee.
 * Missing fields amplify too: 1,024 empty Evidence objects create
 * 16,384 issues and about 26 MiB heapUsed delta before error formatting. Use
 * an allowance no larger than that measured structured case, rather than
 * extrapolating the scalar-only measurements to larger batches;
 * operators may select another finite allowance for their workload.
 */
export const DEFAULT_MCP_MAX_INPUT_ELEMENTS = 1_024;

/** One element is the smallest admission that still accepts a call. */
export const MINIMUM_MCP_MAX_INPUT_ELEMENTS = 1;

/** Combined elements and members must stay exactly representable. */
export const MAXIMUM_MCP_MAX_INPUT_ELEMENTS = Number.MAX_SAFE_INTEGER;

const setting = "REA_MCP_MAX_INPUT_ELEMENTS";
const constraint = `${setting} must be a positive decimal safe integer counting combined array elements and object members; the default is ${String(DEFAULT_MCP_MAX_INPUT_ELEMENTS)}.`;

/**
 * The input element allowance this process enforced. Only a restart reads a
 * new value, so this is an environment control rather than a runtime setting.
 */
export const mcpInputElementLimit = (
  effectiveElements: number,
): Extract<AnalysisControlLimit, { readonly control_kind: "environment" }> => ({
  control_kind: "environment",
  environment: setting,
  effective_value: effectiveElements,
  unit: "count",
  minimum: MINIMUM_MCP_MAX_INPUT_ELEMENTS,
  maximum: MAXIMUM_MCP_MAX_INPUT_ELEMENTS,
  default_value: DEFAULT_MCP_MAX_INPUT_ELEMENTS,
  applies_at: "next_startup",
});

export const mcpInputBudgetSchema = positiveDecimalIntegerSchema(
  MINIMUM_MCP_MAX_INPUT_ELEMENTS,
  MAXIMUM_MCP_MAX_INPUT_ELEMENTS,
  constraint,
);

/** Invalid resource settings fail explicitly rather than disabling admission. */
export const parseMcpInputBudget = defaultedNumberSettingParser(
  setting,
  mcpInputBudgetSchema,
  constraint,
  DEFAULT_MCP_MAX_INPUT_ELEMENTS,
  (value) => value,
);
