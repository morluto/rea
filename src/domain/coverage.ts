import { z } from "zod";

export const coverageStatusSchema = z.enum(["complete", "partial", "unknown"]);
export type CoverageStatus = z.infer<typeof coverageStatusSchema>;

export const knownCoverageStatusSchema = coverageStatusSchema.exclude([
  "unknown",
]);
export type KnownCoverageStatus = z.infer<typeof knownCoverageStatusSchema>;

export const completeOrUnknownCoverageSchema = coverageStatusSchema.exclude([
  "partial",
]);

export const joinCoverageStatus = (
  parts: readonly [CoverageStatus, ...CoverageStatus[]],
): CoverageStatus =>
  parts.includes("unknown")
    ? "unknown"
    : parts.includes("partial")
      ? "partial"
      : "complete";
