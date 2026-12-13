import { partitionPoint } from "./partitionPoint.js";

/** First index at or above the target in a dense ascending numeric array. */
export const lowerBoundNumber = (
  values: readonly number[],
  target: number,
): number => {
  return partitionPoint(values.length, (middle) => values[middle]! < target);
};
