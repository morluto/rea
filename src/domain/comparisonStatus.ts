import { z } from "zod";

/**
 * Canonical top-level comparison outcome shared by every comparison
 * pipeline. Pipeline-native detail enums keep their wire schemas, while
 * shared result contracts use this canonical triple.
 */
export const comparisonStatusSchema = z.enum([
  "unchanged",
  "changed",
  "unknown",
]);

type ComparisonStatus = z.output<typeof comparisonStatusSchema>;

/** Observed changes take precedence. Unselected rows are neutral. */
export const comparisonStatusForRows = (
  rows: readonly { readonly status: ComparisonStatus | "not_compared" }[],
): ComparisonStatus => {
  if (rows.some(({ status }) => status === "changed")) return "changed";
  return rows.some(({ status }) => status === "unknown")
    ? "unknown"
    : "unchanged";
};
