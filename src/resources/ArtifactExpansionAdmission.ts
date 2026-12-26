import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { Budget } from "../domain/budget.js";
import type { ArtifactReaderFailure } from "./ArtifactReader.js";
import { artifactReaderLimitFailure } from "./ArtifactReaderLimits.js";

type ExpansionBoundary = "capacity" | "memory";
type ExpansionRequirement = "exact" | "lower-bound";

const effectiveExpansionBytes = (
  encodedBytes: number,
  expandedBytes: number | undefined,
): number => expandedBytes ?? artifactExpansionBudgetBytes(encodedBytes);

const expansionRefusal = (
  maximum: number,
  required: number | bigint,
  boundary: ExpansionBoundary,
  requirement: ExpansionRequirement,
): ArtifactReaderFailure =>
  artifactReaderLimitFailure(
    "artifact_limits.expanded_bytes",
    maximum,
    "bytes",
    requirement === "exact" ? required : { lowerBound: required },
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
  requirement: ExpansionRequirement,
  measureRequiredBytes?: () => number | bigint,
): ArtifactReaderFailure | undefined => {
  if (budget.tryCharge(bytes)) return undefined;
  const required =
    measureRequiredBytes?.() ?? BigInt(budget.used) + BigInt(bytes);
  return expansionRefusal(budget.maximum, required, boundary, requirement);
};

export const admitArtifactExpansion = (
  declared: number | bigint,
  encodedBytes: number,
  expandedBytes: number | undefined,
  boundary: ExpansionBoundary = "capacity",
): number => {
  const budget = effectiveExpansionBytes(encodedBytes, expandedBytes);
  if (declared > budget)
    throw expansionRefusal(budget, declared, boundary, "exact");
  return budget;
};
