import type { FixedAllowance } from "../domain/fixedAllowanceRemediation.js";
import {
  fixedCeilingConstraint,
  type AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import { zipMemberCountConstraint } from "../config/artifactMemberCount.js";
import type { ArtifactLimitBoundary } from "../domain/artifactOperationError.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";
import {
  artifactReaderLimitFact,
  type ArtifactReaderLimitFact,
  type ArtifactReaderRequirement,
  type ArtifactMemberCount,
  type ArtifactReaderLimitParameter,
} from "../domain/artifactReaderLimits.js";

export const artifactReaderLimitFailure = (
  parameter: ArtifactReaderLimitParameter,
  effectiveValue: number,
  unit: ArtifactReaderLimitFact["unit"],
  requirement?: ArtifactReaderRequirement,
  boundary: ArtifactLimitBoundary = "capacity",
): ArtifactReaderFailure => {
  const readerLimit = artifactReaderLimitFact(
    parameter,
    effectiveValue,
    unit,
    requirement,
  );
  const { required_value: required, lower_bound: lowerBound } = readerLimit;
  const amount =
    lowerBound !== undefined
      ? `. The operation requires at least ${String(lowerBound)} ${unit}. The full total is unknown.`
      : required !== undefined
        ? `; requires ${String(required)} ${unit}.`
        : ".";
  const detail = `Artifact admission reached ${parameter} (${String(effectiveValue)} ${unit})${amount}`;
  return new ArtifactReaderFailure("limit", detail, {
    boundary,
    userMessage: detail,
    readerLimit,
  });
};

export const zipPackageConstraint = (
  operation: string,
  cause: ArtifactReaderFailure,
  memberCount: ArtifactMemberCount | undefined,
  expansionAllowance: FixedAllowance,
): AnalysisResourceConstraintError | undefined => {
  if (cause.fixedAllowance !== undefined)
    return fixedCeilingConstraint(
      operation,
      cause.boundary ?? "memory",
      cause.message,
      cause.fixedAllowance,
      { cause },
    );
  const limit = cause.readerLimit;
  if (limit?.parameter !== "artifact_limits.expanded_bytes")
    return memberCount === undefined
      ? undefined
      : zipMemberCountConstraint(operation, cause, memberCount);
  const {
    effective_value: maximum,
    required_value: required,
    lower_bound: lowerBound,
  } = limit;
  const amount =
    required !== undefined
      ? ` (${String(required)} bytes)`
      : lowerBound !== undefined
        ? ` (at least ${String(lowerBound)} bytes)`
        : "";
  return fixedCeilingConstraint(
    operation,
    cause.boundary ?? "capacity",
    `The declared ZIP member sizes${amount} exceed the ${String(maximum)}-byte expansion allowance.`,
    {
      ...expansionAllowance,
      limit: maximum,
      unit: limit.unit,
    },
    {
      cause,
      reportedLimits: {
        max_expanded_bytes: maximum,
        ...(required === undefined
          ? {}
          : { required_expanded_bytes: required }),
        ...(lowerBound === undefined
          ? {}
          : { expanded_bytes_lower_bound: lowerBound }),
      },
    },
  );
};
