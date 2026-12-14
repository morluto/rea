import type { JsonValue } from "./jsonValue.js";
import { jsonValueByteLength } from "./jsonValueByteLength.js";

/**
 * Items retained up to a maximum, with how many more were offered. A bounded
 * list never drops an item without counting it, so a consumer can always say
 * that more exist and how many.
 */
export interface BoundedList<T> {
  readonly items: readonly T[];
  readonly omitted: number;
}

/**
 * Retain the first `maximum` items and count the rest, adding to `omitted`
 * items an earlier bound already left out.
 */
export const boundedList = <T>(
  items: readonly T[],
  maximum: number,
  omitted = 0,
): BoundedList<T> => ({
  items: items.slice(0, maximum),
  omitted: omitted + Math.max(0, items.length - maximum),
});

/**
 * Retain leading items while the compact JSON array of those retained fits
 * `maximumBytes`, and count the rest. The first item that does not fit ends
 * the list, so a retained prefix keeps its source order.
 */
export const byteBoundedMappedList = <Input, Output>(
  items: readonly Input[],
  maximumBytes: number,
  project: (item: Input) => Output,
): { items: Output[]; omitted: number } => {
  let bytes = 2;
  const kept: Output[] = [];
  for (const input of items) {
    const item = project(input);
    const added =
      jsonValueByteLength(item as JsonValue, maximumBytes - bytes) +
      Number(kept.length > 0);
    if (bytes + added > maximumBytes) break;
    bytes += added;
    kept.push(item);
  }
  return { items: kept, omitted: items.length - kept.length };
};

/** Bound existing rows through the same prefix-sizing owner. */
export const byteBoundedList = <T>(
  items: readonly T[],
  maximumBytes: number,
): { items: T[]; omitted: number } =>
  byteBoundedMappedList(items, maximumBytes, (item) => item);

/** Collects items up to a maximum and counts each item offered past it. */
export class BoundedListCollector<T> {
  readonly #items: T[] = [];
  #omitted = 0;

  constructor(readonly maximum: number) {}

  push(item: T): void {
    if (this.#items.length < this.maximum) this.#items.push(item);
    else this.#omitted += 1;
  }

  /** Whether a retained item equals `item`; omitted items are not kept. */
  retains(item: T): boolean {
    return this.#items.includes(item);
  }

  toList(): BoundedList<T> {
    return { items: [...this.#items], omitted: this.#omitted };
  }
}

/**
 * The retained items joined by `separator`, then "and N more" for the omitted
 * ones: `a; b; and 3 more`.
 */
export const describeBoundedList = (
  list: BoundedList<string>,
  separator: string,
): string => {
  if (list.omitted === 0) return list.items.join(separator);
  const rest = `and ${String(list.omitted)} more`;
  return list.items.length === 0
    ? rest
    : `${list.items.join(separator)}${separator}${rest}`;
};
