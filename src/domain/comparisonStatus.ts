import { z } from "zod";

export const comparisonStatusSchema = z.enum([
  "unchanged",
  "changed",
  "unknown",
]);

type ComparisonStatus = z.output<typeof comparisonStatusSchema>;

export const comparisonStatusForRows = (
  rows: readonly { readonly status: ComparisonStatus | "not_compared" }[],
): ComparisonStatus => {
  if (rows.some(({ status }) => status === "changed")) return "changed";
  return rows.some(({ status }) => status === "unknown")
    ? "unknown"
    : "unchanged";
};
