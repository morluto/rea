import { AnalysisResourceConstraintError } from "../analysisErrorCore.js";
import {
  parameterBudgetLimit,
  type ParameterBudget,
} from "../parameterBudget.js";
import {
  API_CONTRACT_FACT_BYTES,
  API_CONTRACT_OPERATION,
} from "./apiContract.js";

export const API_CONTRACT_FACT_BYTES_BUDGET = {
  minimum: 1,
  maximum: 128 * 1024 * 1024,
  default_value: API_CONTRACT_FACT_BYTES,
  unit: "bytes",
} as const satisfies ParameterBudget;

export const contractFactLimitFailure = (
  maxFactBytes: number,
  reason: string,
  reportedLimit: "representation_bytes" | "retained_fact_allowance",
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    API_CONTRACT_OPERATION,
    "memory",
    reason,
    { [reportedLimit]: maxFactBytes },
    {
      limit: parameterBudgetLimit(
        "max_fact_bytes",
        API_CONTRACT_FACT_BYTES_BUDGET,
        maxFactBytes,
      ),
      retryable: false,
    },
  );
