/** First index at or above the target in a dense ascending numeric array. */
export const lowerBoundNumber = (
  values: readonly number[],
  target: number,
): number => {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (values[middle]! < target) low = middle + 1;
    else high = middle;
  }
  return low;
};
