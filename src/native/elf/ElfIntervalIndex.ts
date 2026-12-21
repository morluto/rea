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
  const ordered: IndexedInterval<T>[] = [];
  const endpointPositions = new Map<bigint, number>();
  for (const interval of intervals) {
    if (interval.high <= interval.low) continue;
    ordered.push(interval);
    endpointPositions.set(interval.low, 0);
    endpointPositions.set(interval.high, 0);
  }
  if (ordered.length === 0) return () => undefined;
  const boundaries = [...endpointPositions.keys()].sort(compareBig);
  for (const [position, boundary] of boundaries.entries())
    endpointPositions.set(boundary, position);
  const segments = boundaries.length - 1;
  const owners = new Array<T | undefined>(segments).fill(undefined);
  const next = new Int32Array(segments + 1);
  for (let index = 0; index < next.length; index += 1) next[index] = index;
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
  ordered.sort((left, right) => prefer(left.value, right.value));
  for (const interval of ordered) {
    const last = endpointPositions.get(interval.high)!;
    let segment = find(endpointPositions.get(interval.low)!);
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
