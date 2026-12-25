export const fitsMcpRecoveryArguments = (
  arguments_: unknown,
  maximumInputElements: number | undefined,
): boolean => {
  if (maximumInputElements === undefined) return true;
  let remaining = maximumInputElements;
  const pending = [arguments_];
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value !== "object") continue;
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      if (--remaining < 0) return false;
      if (child !== null && typeof child === "object") pending.push(child);
    }
  }
  return true;
};
