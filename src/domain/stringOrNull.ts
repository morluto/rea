export const stringOrNull = (value: unknown): string | null =>
  typeof value === "string" ? value : null;
