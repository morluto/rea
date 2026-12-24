import type { ArtifactLimitBoundary } from "../domain/artifactOperationError.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";
import {
  artifactReaderLimitMaximum,
  type ArtifactReaderLimitParameter,
} from "../domain/artifactReaderLimits.js";

export const artifactReaderLimitFailure = (
  parameter: ArtifactReaderLimitParameter,
  effectiveValue: number,
  unit: "bytes" | "count",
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
  const recovery = canIncrease
    ? `Select a larger ${parameter} (1..${String(maximum)} ${unit}) and retry the same complete artifact. Changes apply on the next call without restarting REA.`
    : `No supported increase to ${parameter} can admit this observation; the maximum is ${String(maximum)} ${unit}. Keep the complete input and inspect its declared dimensions and validity. If those declarations are valid, use an explicitly selected format-specific reader that supports the required representation.`;
  const amount =
    required === undefined
      ? "."
      : partial
        ? `. The observed entries require at least ${String(required)} ${unit}. The full total is unknown.`
        : `; requires ${String(required)} ${unit}.`;
  const detail = `Artifact admission reached ${parameter} (${String(effectiveValue)} ${unit})${amount} ${recovery} Delivery paging does not raise this producer admission.`;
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
      update_mode: "parameter" as const,
      pending_restart: false as const,
    },
  });
};
