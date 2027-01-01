import { expect } from "vitest";
import { AnalysisResourceConstraintError } from "../../src/domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";
import {
  analysisRefusalRemediation,
  type AdjustableBudget,
} from "../../src/domain/analysisRefusal.js";
import type { Result } from "../../src/domain/result.js";

export const expectAdjustableBudgetRefusal = (
  result: Result<unknown, unknown>,
  operation: string,
  label: string,
) => {
  if (result.ok || !(result.error instanceof AnalysisResourceConstraintError))
    throw new Error(`Expected ${label} refusal`);
  const projected = projectAnalysisError(result.error);
  expect(projected.remediation.action).toBe(
    analysisRefusalRemediation({
      kind: "adjustable_budget",
      operation,
      budget: (projected.details as { readonly limit: AdjustableBudget }).limit,
    }),
  );
  return { error: result.error, projected };
};
