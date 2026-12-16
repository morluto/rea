/** Compare strings lexicographically by Unicode code point, independent of locale. */
export const compareUnicodeCodePoints = (
  left: string,
  right: string,
): number => {
  if (left === right) return 0;
  let index = 0;
  while (index < left.length && index < right.length) {
    const leftPoint = left.codePointAt(index) ?? 0;
    const rightPoint = right.codePointAt(index) ?? 0;
    const difference = leftPoint - rightPoint;
    if (difference !== 0) return difference;
    index += leftPoint > 0xffff ? 2 : 1;
  }
  return index === left.length ? -1 : 1;
};

/**
 * JSON tuple key for deduplication/sorting. Unlike `\0`-joins, it preserves
 * boundaries when string components contain NUL. Callers must account for JSON
 * serialization semantics, such as undefined array elements becoming null.
 */
export const compositeKey = (parts: readonly unknown[]): string =>
  JSON.stringify(parts);
