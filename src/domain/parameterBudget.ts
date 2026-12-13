import { z } from "zod";

import type { AnalysisParameterLimit } from "./analysisSettings.js";

/**
 * One caller-selected per-call budget: the range its schema accepts, the value
 * used when it is omitted, and its unit. The same object builds the schema and
 * the refusal's `details.limit`, so the reported range is the one the next
 * call accepts.
 */
export interface ParameterBudget {
  readonly minimum: number;
  readonly maximum: number;
  readonly default_value: number;
  readonly unit: AnalysisParameterLimit["unit"];
}

/** The integer schema of a per-call budget, defaulting when omitted. */
export const parameterBudgetSchema = (budget: ParameterBudget) =>
  z
    .number()
    .int()
    .min(budget.minimum)
    .max(budget.maximum)
    .default(budget.default_value);

/**
 * The per-call control that stopped an operation, named by its contract
 * field; each adapter names the option that sets it. The structured
 * control can carry a numeric requirement when the parser reports one.
 */
export const parameterBudgetLimit = (
  parameter: string,
  budget: ParameterBudget,
  effectiveValue: number,
  requiredValue?: number | bigint,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter,
  effective_value: effectiveValue,
  unit: budget.unit,
  minimum: budget.minimum,
  maximum: budget.maximum,
  default_value: budget.default_value,
  applies_at: "next_call",
  ...(typeof requiredValue === "number"
    ? { required_value: requiredValue }
    : {}),
});

/** Bind a reader's parameter names to the bounds its input schema uses. */
export const parameterBudgetLimitFor =
  <Key extends string>(budgets: Readonly<Record<Key, ParameterBudget>>) =>
  (
    parameter: Key,
    effectiveValue: number,
    requiredValue?: number | bigint,
  ): AnalysisParameterLimit =>
    parameterBudgetLimit(
      parameter,
      budgets[parameter],
      effectiveValue,
      requiredValue,
    );

/** Bind budget defaults, preserving every explicit selection. */
export const parameterBudgetDefaultsFor =
  <Key extends string>(
    budgets: Readonly<Record<Key, Pick<ParameterBudget, "default_value">>>,
  ) =>
  (
    selected?: Readonly<Partial<Record<Key, number | undefined>>>,
  ): Readonly<Record<Key, number>> => {
    const resolved: Record<string, number> = {};
    for (const key of Object.keys(budgets) as Key[])
      resolved[key] = selected?.[key] ?? budgets[key].default_value;
    return resolved as Record<Key, number>;
  };
