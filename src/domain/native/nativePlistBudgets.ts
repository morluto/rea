import {
  parameterBudgetLimitFor,
  type ParameterBudget,
} from "../parameterBudget.js";

/**
 * Default input ceiling; matches native command output. Projection is
 * bounded separately.
 */
export const MAX_NATIVE_PLIST_BYTES = 64 * 1024 * 1024;
/** Default decode allowance for one plist's expanded representation. */
export const MAX_NATIVE_PLIST_DECODE_BYTES = 64 * 1024 * 1024;

/** The per-call budgets of `inspect_plist`. */
export const NATIVE_PLIST_BUDGETS = {
  max_input_bytes: {
    minimum: 64,
    maximum: 512 * 1024 * 1024,
    default_value: MAX_NATIVE_PLIST_BYTES,
    unit: "bytes",
  },
  max_decode_bytes: {
    minimum: 64,
    maximum: 512 * 1024 * 1024,
    default_value: MAX_NATIVE_PLIST_DECODE_BYTES,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;
export type NativePlistBudget = keyof typeof NATIVE_PLIST_BUDGETS;

/** The per-call budget that stopped a plist inspection. */
export const nativePlistBudgetLimit = parameterBudgetLimitFor(
  NATIVE_PLIST_BUDGETS,
);
