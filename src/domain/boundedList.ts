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
  const maximumItems = Number.isNaN(maximum) ? 0 : Math.max(0, maximum);
  const retained = items.slice(0, maximumItems);
  return {
    items: retained,
    omitted: omitted + (items.length - retained.length),
  };
};

export const byteBoundedMappedList = <Input, Output>(
  items: readonly Input[],
  maximumBytes: number,
  project: (item: Input) => Output,
): { items: Output[]; omitted: number } => {
  if (Number.isNaN(maximumBytes)) return { items: [], omitted: items.length };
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

export const byteBoundedList = <T>(
  items: readonly T[],
  maximumBytes: number,
): { items: T[]; omitted: number } =>
  byteBoundedMappedList(items, maximumBytes, (item) => item);

export class BoundedListCollector<T> {
  readonly #items: T[] = [];
  #omitted = 0;

  constructor(readonly maximum: number) {}

  push(item: T): void {
    if (this.#items.length + 1 <= this.maximum) this.#items.push(item);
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
