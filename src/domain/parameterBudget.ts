import { z } from "zod";

import type { AnalysisParameterLimit } from "./analysisSettings.js";

export interface ParameterBudget {
  readonly minimum: number;
  readonly maximum: number;
  readonly default_value: number;
  readonly unit: AnalysisParameterLimit["unit"];
}

export const parameterBudgetSchema = (budget: ParameterBudget) =>
  z
    .number()
    .int()
    .min(budget.minimum)
    .max(budget.maximum)
    .default(budget.default_value);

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
