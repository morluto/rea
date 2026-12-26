import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { Budget } from "../domain/budget.js";
import type { ArtifactReaderFailure } from "./ArtifactReader.js";
import { artifactReaderLimitFailure } from "./ArtifactReaderLimits.js";

type ExpansionBoundary = "capacity" | "memory";
type ExpansionRequirement = {
  readonly bytes: number | bigint;
  readonly precision: "exact" | "lower-bound";
};

const effectiveExpansionBytes = (
  encodedBytes: number,
  expandedBytes: number | undefined,
): number => expandedBytes ?? artifactExpansionBudgetBytes(encodedBytes);

const expansionRefusal = (
  maximum: number,
  boundary: ExpansionBoundary,
  { bytes, precision }: ExpansionRequirement,
): ArtifactReaderFailure =>
  artifactReaderLimitFailure(
    "artifact_limits.expanded_bytes",
    maximum,
    "bytes",
    precision === "exact" ? bytes : { lowerBound: bytes },
    boundary,
  );

export const createArtifactExpansionBudget = (
  encodedBytes: number,
  expandedBytes: number | undefined,
): Budget => new Budget(effectiveExpansionBytes(encodedBytes, expandedBytes));

export const chargeArtifactExpansion = (
  budget: Budget,
  bytes: number,
  boundary: ExpansionBoundary,
  requirement: ExpansionRequirement["precision"] | (() => ExpansionRequirement),
): ArtifactReaderFailure | undefined => {
  if (budget.tryCharge(bytes)) return undefined;
  const required =
    typeof requirement === "function"
      ? requirement()
      : { bytes: BigInt(budget.used) + BigInt(bytes), precision: requirement };
  return expansionRefusal(budget.maximum, boundary, required);
};

export const admitArtifactExpansion = (
  declared: number | bigint,
  encodedBytes: number,
  expandedBytes: number | undefined,
  boundary: ExpansionBoundary = "capacity",
): number => {
  const budget = effectiveExpansionBytes(encodedBytes, expandedBytes);
  if (declared > budget)
    throw expansionRefusal(budget, boundary, {
      bytes: declared,
      precision: "exact",
    });
  return budget;
};
