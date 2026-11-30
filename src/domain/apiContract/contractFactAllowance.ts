import { fixedAllowanceOptions } from "../fixedAllowanceRemediation.js";
import { API_CONTRACT_FACT_BYTES } from "./apiContract.js";

export const contractFactAllowance = fixedAllowanceOptions(
  "The API contract retained-facts allowance",
  "parser",
  {
    limit: API_CONTRACT_FACT_BYTES,
    unit: "bytes",
    narrowing:
      "Select smaller complete contract documents. Page size does not raise the parser allowance; retain any partial observation returned with the refusal.",
  },
);
