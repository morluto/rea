/** The value when it is a string, absent otherwise. */
export const stringOrNull = (value: unknown): string | null =>
  typeof value === "string" ? value : null;
