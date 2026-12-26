const remainingInputElements = (
  arguments_: unknown,
  maximumInputElements: number | undefined,
): number => {
  if (maximumInputElements === undefined) return Number.POSITIVE_INFINITY;
  let remaining = maximumInputElements;
  const pending = [arguments_];
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value !== "object") continue;
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      if (--remaining < 0) return remaining;
      if (child !== null && typeof child === "object") pending.push(child);
    }
  }
  return remaining;
};

export const fitsMcpRecoveryArguments = (
  arguments_: unknown,
  maximumInputElements: number | undefined,
): boolean => remainingInputElements(arguments_, maximumInputElements) >= 0;

export const discoveryNameCapacity = (
  maximumInputElements: number | undefined,
) => remainingInputElements({ names: [] }, maximumInputElements);
