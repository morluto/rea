import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";

export const sameOrderedStrings = (
  left: readonly string[],
  right: readonly string[],
): boolean => {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1)
    if (left[index] !== right[index]) return false;
  return true;
};

export const uniqueSorted = <Value extends string>(
  values: readonly Value[],
): Value[] => [...new Set(values)].sort(compareUnicodeCodePoints);

export const sortByStringKey = <
  Key extends string,
  Row extends Record<Key, string>,
>(
  rows: Row[],
  key: Key,
): Row[] =>
  rows.sort((left, right) => compareUnicodeCodePoints(left[key], right[key]));

export const firstNonIncreasingIndex = (
  values: readonly string[],
): number | undefined => {
  for (let index = 1; index < values.length; index += 1)
    if (
      compareUnicodeCodePoints(values[index - 1] ?? "", values[index] ?? "") >=
      0
    )
      return index;
  return undefined;
};

export const firstDuplicateIndex = (
  values: readonly string[],
): number | undefined => {
  const seen = new Set<string>();
  const index = values.findIndex((value) => {
    if (seen.has(value)) return true;
    seen.add(value);
    return false;
  });
  return index < 0 ? undefined : index;
};

export const uniqueSortedBy = <Value>(
  values: readonly Value[],
  key: (value: Value) => string,
  retain: "first" | "last" = "last",
): Value[] => {
  const byKey = new Map<string, Value>();
  for (const value of values) {
    const identity = key(value);
    if (retain === "last" || !byKey.has(identity)) byKey.set(identity, value);
  }
  return [...byKey]
    .sort(([left], [right]) => compareUnicodeCodePoints(left, right))
    .map(([, value]) => value);
};

export const compareUtf16Strings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export const isSortedUniqueAscii = (values: readonly string[]): boolean =>
  values.every(
    (value, index) =>
      index === 0 || compareUtf16Strings(values[index - 1] ?? "", value) < 0,
  );
