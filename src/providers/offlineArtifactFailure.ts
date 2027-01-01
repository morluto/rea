import {
  ArtifactReaderFailure,
  selectedFileRequirement,
  projectOwnedArtifactInputFailure,
  type ArtifactFilePrimaryFacts,
  type RequestField,
  artifactOperationReason,
} from "../resources/index.js";
import type {
  AnalysisError,
  AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import {
  measuredReaderConstraint,
  parameterFileSizeCeiling,
  parameterFileSizeConstraint,
} from "../domain/analysisErrorCore.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { ArtifactOperationError } from "../domain/artifactOperationError.js";
import {
  parseFailureAnalysisError,
  parseLimitConstraint,
} from "../domain/parseFailureAnalysisError.js";
import { decodeLimit } from "../domain/parseFailure.js";
import type { AnalysisParameterLimit } from "../domain/analysisSettings.js";
import type { ProviderFailureDialect } from "./classifyProviderFailure.js";

type ArtifactOperation = ConstructorParameters<
  typeof ArtifactOperationError
>[0];

export type OfflineArtifactDialectOptions = {
  readonly providerId: string;
  readonly path: string;
  readonly description: string;
  readonly field?: RequestField;
  readonly recognise?: (
    cause: unknown,
    origin: ArtifactFilePrimaryFacts["origin"],
  ) => AnalysisError | undefined;
  readonly unclassified?: (
    cause: unknown,
    origin: ArtifactFilePrimaryFacts["origin"],
  ) => AnalysisError;
} & (
  | { readonly operation: ArtifactOperation; readonly fallbackMessage: string }
  | { readonly operation: string; readonly fallbackMessage?: never }
) &
  (
    | {
        readonly fileSize?: (cause: ArtifactReaderFailure) => AnalysisError;
        readonly readerLimits?: never;
      }
    | {
        readonly fileSize?: never;
        readonly readerLimits: {
          readonly fileSize: AnalysisParameterLimit;
          readonly context: Readonly<Record<string, number>>;
        };
      }
  );

export const offlineArtifactFailureDialect = (
  facts: ArtifactFilePrimaryFacts,
  options: OfflineArtifactDialectOptions,
): ProviderFailureDialect => {
  const { operation, providerId, path, description, field, readerLimits } =
    options;
  const { origin } = facts;
  const fileSize =
    readerLimits === undefined
      ? options.fileSize
      : (cause: ArtifactReaderFailure) =>
          parameterFileSizeConstraint(
            operation,
            cause.message,
            readerLimits.fileSize,
            cause.observedBytes,
            { cause, reportedLimitContext: readerLimits.context },
          );
  const readerLimitConstraint = (failure: ArtifactReaderFailure) => {
    if (failure.boundary === "file-size") return fileSize?.(failure);
    if (readerLimits === undefined)
      return failure.boundary === undefined ? fileSize?.(failure) : undefined;
    return measuredReaderConstraint(
      operation,
      failure.boundary ?? "memory",
      failure,
      {
        ...readerLimits.context,
        [readerLimits.fileSize.parameter]:
          readerLimits.fileSize.effective_value,
      },
    );
  };
  return {
    providerId,
    operation,
    recognise: (failure) =>
      options.recognise?.(failure, origin) ??
      (origin === "owned-or-classified" &&
      failure instanceof ArtifactReaderFailure &&
      failure.reason === "limit"
        ? readerLimitConstraint(failure)
        : undefined) ??
      parseFailureAnalysisError(operation, path, failure) ??
      projectOwnedArtifactInputFailure(facts, operation, path, field),
    file: {
      path,
      description,
      ...(field === undefined ? {} : { field }),
      ...(fileSize === undefined ? {} : { fileSize }),
    },
    unclassified: (failure) => {
      if (options.unclassified !== undefined)
        return options.unclassified(failure, origin);
      if (options.fallbackMessage !== undefined)
        return new ArtifactOperationError(
          options.operation,
          origin === "owned-or-classified" &&
            failure instanceof ArtifactReaderFailure
            ? artifactOperationReason(failure)
            : "io",
          undefined,
          failure instanceof Error ? failure.message : options.fallbackMessage,
          { cause: failure },
        );
      return new ProviderAdapterError(providerId, operation, {
        cause: failure,
        diagnostics: { path, reason: errorMessage(failure) },
      });
    },
  };
};

export const artifactFileSizeConstraint = (
  operation: string,
  format: string,
  cause: ArtifactReaderFailure,
  limit: AnalysisParameterLimit,
  details: AnalysisErrorOptions & { readonly path?: string } = {},
) => {
  const required = cause.observedBytes;
  const ceiling = parameterFileSizeCeiling(limit, required);
  return parseLimitConstraint(
    operation,
    "file-size",
    decodeLimit(
      format,
      cause.message,
      {
        name: limit.parameter,
        maximum: limit.effective_value,
        ...(required === undefined ? {} : { required }),
      },
      { cause },
    ),
    {
      ...details,
      retryable: false,
      ...(ceiling === undefined
        ? { limit: { ...limit, ...selectedFileRequirement(cause) } }
        : { limit: undefined, fixedAllowance: ceiling }),
    },
  );
};

export const artifactFileSizeConstraintFor =
  (
    operation: string,
    format: string,
    readLimit: () => AnalysisParameterLimit,
  ) =>
  (cause: ArtifactReaderFailure) =>
    artifactFileSizeConstraint(operation, format, cause, readLimit());
