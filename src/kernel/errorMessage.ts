export const errorMessage = (cause: unknown): string => {
  try {
    return String(cause instanceof Error ? cause.message : cause);
  } catch {
    return "Unable to describe the error";
  }
};
