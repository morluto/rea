import type { AnalysisParameterLimit } from "../analysisSettings.js";

import {
  parameterBudgetLimit,
  type ParameterBudget,
} from "../parameterBudget.js";

/** The per-call read budgets an ELF reader accepts. */
export interface ElfReadBudgets {
  readonly max_file_bytes: ParameterBudget & { readonly unit: "bytes" };
  readonly max_entries: ParameterBudget & { readonly unit: "count" };
}

/** Smallest `max_file_bytes`: an ELF64 file header. */
export const MINIMUM_ELF_READ_FILE_BYTES = 64;

/** `max_file_bytes` when omitted. */
export const DEFAULT_ELF_READ_FILE_BYTES = 64 * 1024 * 1024;

/**
 * The per-call control that stopped an ELF reader, named by its contract
 * field; each adapter names the option that sets it. The schema owns the same
 * bounds, so the reported range is the one the next call accepts. A
 * measured need above the safe-integer range stays above every maximum.
 */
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
