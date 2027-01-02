import type { Budget } from "./budget.js";
import { decodeLimit, parseFailureFromCause } from "./parseFailure.js";
import type { SwfConversionLimits } from "./formatMetadata/swfMetadata.js";

export interface SwfMediaBudgets {
  readonly work: Budget;
  readonly output: Budget;
  readonly movieBytes: number;
  readonly expandedBytes: number;
  readonly inflatedBytes: number;
}

const tagLimit = "artifact_limits.swf.tag_count";
export const mediaLimit = "swf-generated-media-bytes";

export const stoppedBy = (
  cause: unknown,
  { movieBytes, expandedBytes, inflatedBytes }: SwfMediaBudgets,
): SwfConversionLimits => {
  const failure = parseFailureFromCause(cause)?.failure;
  if (failure?.kind !== "limit") throw cause;
  const { name, maximum, lowerBound } = failure.limit;
  if (lowerBound === undefined) throw cause;
  if (name === tagLimit)
    return [
      {
        parameter: tagLimit,
        effective: maximum,
        required_at_least: lowerBound,
      },
    ];
  if (name !== mediaLimit) throw cause;
  const limits: SwfConversionLimits = [];
  if (lowerBound > movieBytes)
    limits.push({
      parameter: "artifact_limits.swf.movie_bytes",
      effective: movieBytes,
      required_at_least: lowerBound,
    });
  const expanded = inflatedBytes + lowerBound;
  if (expanded > expandedBytes)
    limits.push({
      parameter: "artifact_limits.expanded_bytes",
      effective: expandedBytes,
      required_at_least: expanded,
    });
  return limits;
};

export const conversionLimit = (
  budget: Budget,
  size: number,
  name = mediaLimit,
) =>
  decodeLimit("swf", "SWF conversion exceeds its allowance.", {
    name,
    maximum: budget.maximum,
    lowerBound: budget.used + size,
  });

export const reserve = (budget: Budget, size = 1, name = tagLimit) => {
  if (!budget.tryCharge(size)) throw conversionLimit(budget, size, name);
};
