import { z } from "zod";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { parameterBudgetLimitFor } from "../parameterBudget.js";

/** Defaults for one execution-free managed inspection, not PE format limits. */
export const DEFAULT_MANAGED_SNAPSHOT_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MANAGED_REPRESENTATION_BYTES = 64 * 1024 * 1024;

const managedByteBounds = {
  unit: "bytes",
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;
const managedByteLimit = parameterBudgetLimitFor({
  max_metadata_representation_bytes: {
    ...managedByteBounds,
    default_value: DEFAULT_MANAGED_REPRESENTATION_BYTES,
  },
  max_snapshot_bytes: {
    ...managedByteBounds,
    default_value: DEFAULT_MANAGED_SNAPSHOT_BYTES,
  },
});

/**
 * The per-call control that bounded accounted metadata representation, named
 * by its contract field; each adapter names the option that sets it.
 */
export const managedRepresentationLimit = (
  maximumBytes: number,
): AnalysisParameterLimit =>
  managedByteLimit("max_metadata_representation_bytes", maximumBytes);

/** The selected snapshot ceiling, as the managed tools report it. */
export const managedSnapshotLimit = (
  effectiveValue: number,
): AnalysisParameterLimit =>
  managedByteLimit("max_snapshot_bytes", effectiveValue);

const managedByteBudgetSchema = z.int().positive().optional();

export const managedInspectionBudgetShape = {
  max_snapshot_bytes: managedByteBudgetSchema.describe(
    `Maximum eagerly retained PE snapshot bytes; omitted means ${String(DEFAULT_MANAGED_SNAPSHOT_BYTES)}. Raise for the next call to admit the same larger complete file; no restart. This does not raise metadata representation or host memory.`,
  ),
  max_metadata_representation_bytes: managedByteBudgetSchema.describe(
    `Maximum accounted metadata, CIL and projected JSON bytes; omitted means ${String(DEFAULT_MANAGED_REPRESENTATION_BYTES)}. Raise for the next call after resource-limit coverage, or select fewer type_names for member inspection. No restart; snapshot, transport and host memory limits remain independent.`,
  ),
};
