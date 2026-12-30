import type { FixedAllowance } from "../domain/fixedAllowanceRemediation.js";
import {
  fixedCeilingConstraint,
  type AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import { zipMemberCountConstraint } from "../config/artifactMemberCount.js";
import type { ArtifactLimitBoundary } from "../domain/artifactOperationError.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";
import {
  artifactReaderLimitMaximum,
  type ArtifactMemberCount,
  type ArtifactReaderLimitFact,
  type ArtifactReaderLimitParameter,
} from "../domain/artifactReaderLimits.js";

export const artifactReaderLimitFailure = (
  parameter: ArtifactReaderLimitParameter,
  effectiveValue: number,
  unit: ArtifactReaderLimitFact["unit"],
  requirement?: number | bigint | { readonly lowerBound: number | bigint },
  boundary: ArtifactLimitBoundary = "capacity",
): ArtifactReaderFailure => {
  const partial = typeof requirement === "object";
  const value = partial ? requirement.lowerBound : requirement;
  const required =
    typeof value === "bigint"
      ? value <= Number.MAX_SAFE_INTEGER
        ? Number(value)
        : value.toString()
      : value;
  const maximum = artifactReaderLimitMaximum(parameter);
  const canIncrease =
    effectiveValue < maximum && (value === undefined || value <= maximum);
  const amount =
    required === undefined
      ? "."
      : partial
        ? `. The operation requires at least ${String(required)} ${unit}. The full total is unknown.`
        : `; requires ${String(required)} ${unit}.`;
  const detail = `Artifact admission reached ${parameter} (${String(effectiveValue)} ${unit})${amount}`;
  return new ArtifactReaderFailure("limit", detail, {
    boundary,
    userMessage: detail,
    readerLimit: {
      parameter,
      effective_value: effectiveValue,
      unit,
      minimum: 1,
      maximum,
      ...(required === undefined
        ? {}
        : partial
          ? { lower_bound: required }
          : { required_value: required }),
      applies_at: "next_operation",
      agent_editable: true,
      can_increase: canIncrease,
      update_mode: "parameter",
      pending_restart: false,
    },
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
