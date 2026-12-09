/** Values joined as an English list: "A, B, and C" or "A, B, or C". */
export const humanList = (
  values: readonly string[],
  type: "conjunction" | "disjunction" = "conjunction",
): string => new Intl.ListFormat("en", { type }).format(values);
