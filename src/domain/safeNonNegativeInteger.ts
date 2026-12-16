/** Whether a value is a number that is a safe non-negative integer. */
export const isSafeNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
