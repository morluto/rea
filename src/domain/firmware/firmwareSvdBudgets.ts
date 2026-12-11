import type { ParameterBudget } from "../parameterBudget.js";

/** Limits shared by the CMSIS-SVD node parser and metadata expansion. */
export const SVD_PARAMETER_BUDGETS = {
  max_svd_xml_nodes: {
    minimum: 1,
    maximum: 1_000_000,
    default_value: 200_000,
    unit: "count",
  },
  max_svd_expanded_chars: {
    minimum: 64,
    maximum: 8 * 1024 * 1024,
    default_value: 1 * 1024 * 1024,
    unit: "count",
  },
} as const satisfies Record<string, ParameterBudget>;
