import { partitionPoint } from "./partitionPoint.js";

export const lowerBoundNumber = (
  values: readonly number[],
  target: number,
): number => {
  return partitionPoint(values.length, (middle) => values[middle]! < target);
};
