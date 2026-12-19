const readStringCode = (value: object): string | undefined => {
  if (!("code" in value)) return undefined;
  const code: unknown = value.code;
  return typeof code === "string" ? code : undefined;
};

export const reportedSystemCode = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null
    ? readStringCode(cause)
    : undefined;

export const systemCodeFromError = (cause: unknown): string | undefined =>
  cause instanceof Error ? readStringCode(cause) : undefined;
