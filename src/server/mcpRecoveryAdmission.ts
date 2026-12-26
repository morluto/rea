import { isRecord } from "../kernel/isRecord.js";

function* ownValues(value: Record<string, unknown>) {
  for (const key in value) if (Object.hasOwn(value, key)) yield value[key];
}

const remainingInputElements = (
  arguments_: unknown,
  maximumInputElements: number | undefined,
): number => {
  if (
    maximumInputElements === undefined ||
    maximumInputElements === Number.POSITIVE_INFINITY
  )
    return Number.POSITIVE_INFINITY;
  let remaining = maximumInputElements;
  const pending = [arguments_];
  while (pending.length > 0) {
    const value = pending.pop();
    if (!Array.isArray(value) && !isRecord(value)) continue;
    for (const child of Array.isArray(value) ? value : ownValues(value)) {
      if (--remaining < 0) return remaining;
      if (child !== null && typeof child === "object") pending.push(child);
    }
  }
  return remaining;
};

export const fitsMcpInputLimit = (
  arguments_: unknown,
  maximumInputElements: number | undefined,
): boolean => remainingInputElements(arguments_, maximumInputElements) >= 0;

export const discoveryNameCapacity = (
  maximumInputElements: number | undefined,
) => remainingInputElements({ names: [] }, maximumInputElements);
