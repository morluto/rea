import type { JsonValue } from "./jsonValue.js";
import { jsonValueByteLength } from "./jsonValueByteLength.js";

export interface BoundedList<T> {
  readonly items: readonly T[];
  readonly omitted: number;
}

export const boundedList = <T>(
  items: readonly T[],
  maximum: number,
  omitted = 0,
): BoundedList<T> => {
  // A NaN or negative maximum retains nothing rather than, through slice's
  // from-the-end indexing, almost everything with a miscounted remainder.
  const retained = Number.isNaN(maximum) ? 0 : Math.max(0, maximum);
  return {
    items: items.slice(0, retained),
    omitted: omitted + Math.max(0, items.length - retained),
  };
};

export const byteBoundedList = <T>(
  items: readonly T[],
  maximumBytes: number,
): { items: T[]; omitted: number } => {
  // A NaN byte maximum fits nothing; comparisons against it never break.
  if (Number.isNaN(maximumBytes)) return { items: [], omitted: items.length };
  let bytes = 2;
  let kept = 0;
  for (const item of items) {
    const added =
      jsonValueByteLength(item as JsonValue, maximumBytes - bytes) +
      Number(kept > 0);
    if (bytes + added > maximumBytes) break;
    bytes += added;
    kept += 1;
  }
  return { items: items.slice(0, kept), omitted: items.length - kept };
};

export class BoundedListCollector<T> {
  readonly #items: T[] = [];
  #omitted = 0;

  constructor(readonly maximum: number) {}

  push(item: T): void {
    if (this.#items.length < this.maximum) this.#items.push(item);
    else this.#omitted += 1;
  }

  retains(item: T): boolean {
    return this.#items.includes(item);
  }

  toList(): BoundedList<T> {
    return { items: [...this.#items], omitted: this.#omitted };
  }
}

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
