const readStringCode = (
  value: unknown,
  requireError: boolean,
): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    if (requireError && !(value instanceof Error)) return undefined;
    if (!("code" in value)) return undefined;
    const code: unknown = value.code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
};

export const reportedSystemCode = (cause: unknown): string | undefined =>
  readStringCode(cause, false);

export const systemCodeFromError = (cause: unknown): string | undefined =>
  readStringCode(cause, true);
