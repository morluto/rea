import { optionalSettingParser } from "./optionalSetting.js";
import type { AnalysisControlLimit } from "../domain/analysisSettings.js";
import { positiveDecimalIntegerSchema } from "../domain/positiveDecimalInteger.js";
import { MINIMUM_RESPONSE_BYTES } from "../domain/analysisResourceLimits.js";

// This override supports clients with larger frames. The floor is the SDK's
// default receive-buffer size, owned beside the other delivery limits.

export const MCP_RESPONSE_BUDGET_SETTING = "REA_MCP_MAX_RESPONSE_BYTES";

/** `z.int().safe()` refuses a receive buffer that is not an exact integer. */
export const MAXIMUM_RESPONSE_BYTES = Number.MAX_SAFE_INTEGER;

/**
 * The stdio response budget this process enforced. Only a restart reads a new
 * value, so this is an environment control rather than a runtime setting.
 */
export const mcpResponseBudgetLimit = (
  effectiveResponseBytes: number,
): Extract<AnalysisControlLimit, { readonly control_kind: "environment" }> => ({
  control_kind: "environment",
  environment: MCP_RESPONSE_BUDGET_SETTING,
  effective_value: effectiveResponseBytes,
  unit: "bytes",
  minimum: MINIMUM_RESPONSE_BYTES,
  maximum: MAXIMUM_RESPONSE_BYTES,
  default_value: MINIMUM_RESPONSE_BYTES,
  applies_at: "next_startup",
});

/**
 * Facts for a completed or failed MCP result that exceeded the stdio receive
 * budget. The effective value is the configured receive buffer, including the
 * envelope reservation. REA's reserved string limit is separate from, and
 * lower than, Node's single-string ceiling. This setting raises neither.
 */
export const stdioResponseBudgetRecovery = (
  effectiveResponseBytes: number,
  reservedStringCodeUnits: number,
  nodeStringCeilingCodeUnits: number,
): string =>
  `The effective REA_MCP_MAX_RESPONSE_BYTES value is ${String(effectiveResponseBytes)} bytes (floor ${String(MINIMUM_RESPONSE_BYTES)} bytes, 10 MiB). A change requires restarting the REA process and a matching client receive buffer. It does not raise REA's reserved single-string limit of ${String(reservedStringCodeUnits)} UTF-16 code units or Node's single-string ceiling of ${String(nodeStringCeilingCodeUnits)} UTF-16 code units. This release has no runtime override for either limit.`;

/**
 * Facts for a result that exceeded REA's reserved string limit.
 * `reservedStringCodeUnits` is that REA limit. `nodeStringCeilingCodeUnits`
 * is Node's own ceiling and is not the same number.
 */
export const nodeStringCeilingRecovery = (
  reservedStringCodeUnits: number,
  nodeStringCeilingCodeUnits: number,
): string =>
  `REA's reserved single-string limit is ${String(reservedStringCodeUnits)} UTF-16 code units, below Node's single-string ceiling of ${String(nodeStringCeilingCodeUnits)} UTF-16 code units. This release has no runtime override for either limit, and REA_MCP_MAX_RESPONSE_BYTES does not raise them.`;

const budgetConstraint = `${MCP_RESPONSE_BUDGET_SETTING} must be a decimal safe integer at least ${String(MINIMUM_RESPONSE_BYTES)} bytes, the default stdio receive-buffer size.`;

/** Optional stdio response budget, including room for the protocol envelope. */
export const mcpResponseBudgetSchema = positiveDecimalIntegerSchema(
  MINIMUM_RESPONSE_BYTES,
  MAXIMUM_RESPONSE_BYTES,
  budgetConstraint,
);

/** Parse only the MCP-specific budget without loading unrelated provider settings. */
export const parseMcpResponseBudget = optionalSettingParser(
  MCP_RESPONSE_BUDGET_SETTING,
  mcpResponseBudgetSchema,
  budgetConstraint,
);
