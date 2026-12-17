import { MAXIMUM_GHIDRA_INSTRUCTION_SEARCH_MAX_INSTRUCTIONS } from "../domain/analysisResourceLimits.js";
import { positiveDecimalIntegerSchema } from "../domain/positiveDecimalInteger.js";

export const ghidraInstructionSearchBudgetSchema = positiveDecimalIntegerSchema(
  1,
  MAXIMUM_GHIDRA_INSTRUCTION_SEARCH_MAX_INSTRUCTIONS,
  "Expected a positive decimal integer",
);
