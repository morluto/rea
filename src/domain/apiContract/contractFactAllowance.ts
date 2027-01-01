import {
  parameterBudgetLimit,
  type ParameterBudget,
} from "../parameterBudget.js";
import { decodeLimit } from "../parseFailure.js";
import { parseLimitConstraint } from "../parseFailureAnalysisError.js";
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
) =>
  parseLimitConstraint(
    API_CONTRACT_OPERATION,
    "memory",
    decodeLimit("api-contract", reason, {
      name: "max_fact_bytes",
      maximum: maxFactBytes,
    }),
    {
      legacyMaximumKey: reportedLimit,
      limit: parameterBudgetLimit(
        "max_fact_bytes",
        API_CONTRACT_FACT_BYTES_BUDGET,
        maxFactBytes,
      ),
      retryable: false,
    },
  );
