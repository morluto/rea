import type { AnalysisParameterLimit } from "../analysisSettings.js";

import {
  parameterBudgetLimit,
  type ParameterBudget,
} from "../parameterBudget.js";

export interface ElfReadBudgets {
  readonly max_file_bytes: ParameterBudget & { readonly unit: "bytes" };
  readonly max_entries: ParameterBudget & { readonly unit: "count" };
}

export const MINIMUM_ELF_READ_FILE_BYTES = 64;

export const DEFAULT_ELF_READ_FILE_BYTES = 64 * 1024 * 1024;

export const elfReadBudgetLimit = (
  budgets: ElfReadBudgets,
  parameter: keyof ElfReadBudgets,
  effectiveValue: number,
  requiredValue?: bigint,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    parameter,
    budgets[parameter],
    effectiveValue,
    requiredValue === undefined ? undefined : Number(requiredValue),
  );
