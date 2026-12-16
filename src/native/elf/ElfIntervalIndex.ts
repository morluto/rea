import { compareBigInt as compareBig } from "../../domain/compareBigInt.js";
import { lastAtOrBelow } from "../../domain/virtualFileMapping.js";

export interface IndexedInterval<T> {
  readonly low: bigint;
  readonly high: bigint;
  readonly value: T;
}

export const buildIntervalIndex = <T>(
  intervals: readonly IndexedInterval<T>[],
  prefer: (left: T, right: T) => number,
): ((key: bigint) => T | undefined) => {
  const usable = intervals.filter((interval) => interval.high > interval.low);
  const boundaries = [
    ...new Set(usable.flatMap((interval) => [interval.low, interval.high])),
  ].sort(compareBig);
  const segments = Math.max(0, boundaries.length - 1);
  const owners: Array<T | undefined> = Array.from({ length: segments });
  const next = Int32Array.from({ length: segments + 1 }, (_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (next[root] !== root) root = next[root]!;
    let cursor = index;
    while (next[cursor] !== root) {
      const following = next[cursor]!;
      next[cursor] = root;
      cursor = following;
    }
    return root;
  };
  const ordered = [...usable].sort((left, right) =>
    prefer(left.value, right.value),
  );
  for (const interval of ordered) {
    const last = lastAtOrBelow(boundaries, interval.high);
    let segment = find(lastAtOrBelow(boundaries, interval.low));
    while (segment < last) {
      owners[segment] = interval.value;
      next[segment] = segment + 1;
      segment = find(segment + 1);
    }
  }
  return (key) => {
    const segment = lastAtOrBelow(boundaries, key);
    return segment < 0 || segment >= segments ? undefined : owners[segment];
  };
};
