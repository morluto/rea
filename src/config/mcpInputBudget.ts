import type { AnalysisControlLimit } from "../domain/analysisSettings.js";
import { positiveDecimalIntegerSchema } from "../domain/positiveDecimalInteger.js";
import { defaultedNumberSettingParser } from "./optionalSetting.js";

export const DEFAULT_MCP_MAX_INPUT_ELEMENTS = 1_024;

export const MINIMUM_MCP_MAX_INPUT_ELEMENTS = 1;

export const MAXIMUM_MCP_MAX_INPUT_ELEMENTS = Number.MAX_SAFE_INTEGER;

const setting = "REA_MCP_MAX_INPUT_ELEMENTS";
const constraint = `${setting} must be a positive decimal safe integer counting combined array elements and object members; the default is ${String(DEFAULT_MCP_MAX_INPUT_ELEMENTS)}.`;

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

export const parseMcpInputBudget = defaultedNumberSettingParser(
  setting,
  mcpInputBudgetSchema,
  constraint,
  DEFAULT_MCP_MAX_INPUT_ELEMENTS,
  (value) => value,
);
