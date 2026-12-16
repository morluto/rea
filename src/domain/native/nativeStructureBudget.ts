import { z } from "zod";

import type { AnalysisResourceConstraintError } from "../analysisErrorCore.js";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import {
  DEFAULT_NATIVE_STRUCTURE_BYTES,
  NATIVE_STRUCTURE_LIMIT,
  isNativeStructureFailure,
} from "../binaryContainer.js";
import { parameterBudgetLimit } from "../parameterBudget.js";
import { parseLimitConstraint } from "../parseFailureAnalysisError.js";

export const NATIVE_STRUCTURE_BYTES = {
  minimum: 64,
  maximum: 512 * 1024 * 1024,
  default_value: DEFAULT_NATIVE_STRUCTURE_BYTES,
} as const;

export const maxStructureBytesSchema = z
  .number()
  .int()
  .min(NATIVE_STRUCTURE_BYTES.minimum)
  .max(NATIVE_STRUCTURE_BYTES.maximum)
  .optional()
  .describe(
    "Maximum bytes of one native header, section or load-command table this reader decodes, and of the section names decoded from it (default 16 MiB)",
  );

export interface NativeDirectoryBudgets {
  readonly structureBytes?: number | undefined;
  readonly sourceAndDecodedNamesBytes?: number | undefined;
}

export const nativeStructureLimit = (
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    NATIVE_STRUCTURE_LIMIT,
    { ...NATIVE_STRUCTURE_BYTES, unit: "bytes" },
    effectiveValue,
  );

export const nativeStructureConstraint = (
  operation: string,
  failure: unknown,
  path?: string,
): AnalysisResourceConstraintError | undefined =>
  isNativeStructureFailure(failure)
    ? parseLimitConstraint(operation, "memory", failure, {
        ...(path === undefined ? {} : { path }),
        retryable: false,
        limit: nativeStructureLimit(failure.maximum_bytes),
      })
    : undefined;
