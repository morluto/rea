import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";

const SURROGATE_CODE_UNIT = /[\uD800-\uDFFF]/;

export const containsSurrogateCodeUnit = (value: string): boolean =>
  SURROGATE_CODE_UNIT.test(value);

const allBmpStrings = (values: Iterable<string>): boolean => {
  for (const value of values)
    if (containsSurrogateCodeUnit(value)) return false;
  return true;
};

export const compareUtf16Strings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const SORT_RUN_SIZE = 256;

export function* sortRowsSteps<Row>(
  rows: Row[],
  compare: (left: Row, right: Row) => number,
  checkpoint: (() => boolean) | undefined,
): Generator<void, Row[]> {
  if (checkpoint === undefined || rows.length <= SORT_RUN_SIZE)
    return rows.sort(compare);

  for (let offset = 0; offset < rows.length; offset += SORT_RUN_SIZE) {
    const run = rows.slice(offset, offset + SORT_RUN_SIZE).sort(compare);
    for (let index = 0; index < run.length; index++)
      rows[offset + index] = run[index]!;
    yield;
  }

  let sorted = rows;
  let merged = new Array<Row>(rows.length);
  for (let width = SORT_RUN_SIZE; width < rows.length; width *= 2) {
    for (let offset = 0; offset < rows.length; offset += width * 2) {
      const middle = Math.min(offset + width, rows.length);
      const end = Math.min(offset + width * 2, rows.length);
      let left = offset;
      let right = middle;
      for (let index = offset; index < end; index++) {
        if (checkpoint()) yield;
        if (
          right === end ||
          (left < middle && compare(sorted[left]!, sorted[right]!) <= 0)
        )
          merged[index] = sorted[left++]!;
        else merged[index] = sorted[right++]!;
      }
    }
    [sorted, merged] = [merged, sorted];
  }
  return sorted;
}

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
): Value[] => {
  const unique = [...new Set(values)];
  return allBmpStrings(unique)
    ? unique.sort()
    : unique.sort(compareUnicodeCodePoints);
};

export const sortByStringKey = <
  Key extends string,
  Row extends Record<Key, string>,
>(
  rows: Row[],
  key: Key,
): Row[] => {
  let bmp = true;
  for (let index = 0; index < rows.length; index += 1)
    if (containsSurrogateCodeUnit(rows[index]![key])) {
      bmp = false;
      break;
    }
  return bmp
    ? rows.sort((left, right) => compareUtf16Strings(left[key], right[key]))
    : rows.sort((left, right) =>
        compareUnicodeCodePoints(left[key], right[key]),
      );
};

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
  const entries = [...byKey];
  let bmp = true;
  for (let index = 0; index < entries.length; index += 1)
    if (containsSurrogateCodeUnit(entries[index]![0])) {
      bmp = false;
      break;
    }
  return (
    bmp
      ? entries.sort(([left], [right]) => compareUtf16Strings(left, right))
      : entries.sort(([left], [right]) => compareUnicodeCodePoints(left, right))
  ).map(([, value]) => value);
};

export const sortedPrefix = <Value>(
  values: Iterable<Value>,
  length: number,
  compare: (left: Value, right: Value) => number,
): Value[] => {
  const candidates: Value[] = [];
  if (length === 0) return candidates;
  if (length === 1) {
    for (const value of values)
      if (candidates.length === 0 || compare(value, candidates[0]!) < 0)
        candidates[0] = value;
    return candidates;
  }
  const batchSize = length * 2;
  let ranked = false;
  for (const value of values) {
    if (ranked && compare(value, candidates[length - 1]!) >= 0) continue;
    ranked = false;
    candidates.push(value);
    if (candidates.length < batchSize) continue;
    candidates.sort(compare);
    candidates.length = length;
    ranked = true;
  }
  candidates.sort(compare);
  candidates.length = Math.min(candidates.length, length);
  return candidates;
};

export const isSortedUniqueAscii = (values: readonly string[]): boolean =>
  values.every(
    (value, index) =>
      index === 0 || compareUtf16Strings(values[index - 1] ?? "", value) < 0,
  );
