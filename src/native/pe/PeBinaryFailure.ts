import type { AnalysisParameterLimit } from "../../domain/analysisSettings.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import {
  artifactFileCeilingConstraint,
  artifactReadBudgetConstraint,
  type CompletedStableArtifact,
} from "../../resources/index.js";
import type {
  AnalysisError,
  AnalysisErrorOptions,
  AnalysisPartialObservation,
} from "../../domain/analysisErrorBase.js";
import type { ResourceConstraintRecovery } from "../../domain/analysisErrorCore.js";
import {
  BinaryResourceFailure,
  binaryResourceAllowance,
} from "../../domain/binaryContainer.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";

interface PeBinaryInput {
  readonly path: string;
  readonly max_file_bytes: number;
}
interface PeBinaryFailureOptions<Limit extends string> {
  readonly operation: string;
  readonly providerId: string;
  readonly field?: string;
  readonly description?: string;
  readonly fileCeiling:
    | { readonly name: string; readonly bytes: number }
    | { readonly parameterLimit: AnalysisParameterLimit };
  readonly limits?: readonly Limit[];
  readonly limitRecovery?: (
    limit: Limit,
    failure: BinaryResourceFailure,
  ) => Parameters<typeof parseLimitConstraint>[3];
  readonly completed?: AnalysisPartialObservation;
}

export const projectPeBinaryFailure = <Limit extends string = never>(
  cause: unknown,
  input: PeBinaryInput,
  options: PeBinaryFailureOptions<Limit>,
  snapshot?: CompletedStableArtifact,
): AnalysisError => {
  const { operation, providerId, field, description = "image" } = options;
  return projectOfflineArtifactFailure(
    cause,
    {
      providerId,
      operation,
      path: input.path,
      description,
      ...(field === undefined ? {} : { field }),
      recognise: (failure) => {
        const readBudget = artifactReadBudgetConstraint(operation, failure, {
          max_file_bytes: input.max_file_bytes,
        });
        if (readBudget !== undefined) return readBudget;
        if (
          failure instanceof BinaryResourceFailure &&
          options.limits !== undefined &&
          options.limitRecovery !== undefined
        ) {
          const limit = binaryResourceAllowance(failure, options.limits);
          if (limit === null) return undefined;
          return parseLimitConstraint(operation, "capacity", failure, {
            path: input.path,
            ...options.limitRecovery(limit, failure),
          });
        }
        return undefined;
      },
      fileSize: (failure) => {
        if (!("parameterLimit" in options.fileCeiling))
          return artifactFileCeilingConstraint(
            operation,
            failure,
            options.fileCeiling,
            {
              max_file_bytes: input.max_file_bytes,
            },
          );
        const { parameterLimit } = options.fileCeiling;
        const requiredBytes = failure.observedBytes;
        const limit: AnalysisParameterLimit =
          requiredBytes === undefined ||
          requiredBytes > BigInt(Number.MAX_SAFE_INTEGER)
            ? parameterLimit
            : { ...parameterLimit, required_value: Number(requiredBytes) };
        return parseLimitConstraint(
          operation,
          "file-size",
          decodeLimit(
            "pe",
            failure.message,
            {
              name: parameterLimit.parameter,
              maximum: parameterLimit.effective_value,
              ...(requiredBytes === undefined
                ? {}
                : { required: requiredBytes }),
            },
            { cause: failure },
          ),
          {
            retryable: false,
            limit,
          },
        );
      },
    },
    snapshot,
    options.completed,
  );
};
