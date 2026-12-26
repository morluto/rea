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
import { unattributedResourceConstraint } from "../domain/analysisErrorCore.js";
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
  readonly fileSize?: (cause: ArtifactReaderFailure) => AnalysisError;
  readonly reportedReaderLimits?: Readonly<Record<string, number>>;
  readonly unclassified?: (
    cause: unknown,
    origin: ArtifactFilePrimaryFacts["origin"],
  ) => AnalysisError;
} & (
  | { readonly operation: ArtifactOperation; readonly fallbackMessage: string }
  | { readonly operation: string; readonly fallbackMessage?: never }
);

const recogniseReaderLimit = (
  failure: unknown,
  origin: ArtifactFilePrimaryFacts["origin"],
  { operation, fileSize, reportedReaderLimits }: OfflineArtifactDialectOptions,
): AnalysisError | undefined => {
  if (
    origin !== "owned-or-classified" ||
    !(failure instanceof ArtifactReaderFailure) ||
    failure.reason !== "limit"
  )
    return undefined;
  if (failure.boundary === "file-size") return fileSize?.(failure);
  if (reportedReaderLimits === undefined)
    return failure.boundary === undefined ? fileSize?.(failure) : undefined;
  return unattributedResourceConstraint(
    operation,
    failure.boundary ?? "memory",
    failure.message,
    reportedReaderLimits,
    failure,
  );
};

export const offlineArtifactFailureDialect = (
  facts: ArtifactFilePrimaryFacts,
  options: OfflineArtifactDialectOptions,
): ProviderFailureDialect => {
  const { operation, providerId, path, description, field } = options;
  const { origin } = facts;
  return {
    providerId,
    operation,
    recognise: (failure) =>
      options.recognise?.(failure, origin) ??
      recogniseReaderLimit(failure, origin, options) ??
      parseFailureAnalysisError(operation, path, failure) ??
      projectOwnedArtifactInputFailure(facts, operation, path, field),
    file: {
      path,
      description,
      ...(field === undefined ? {} : { field }),
      ...(options.fileSize === undefined ? {} : { fileSize: options.fileSize }),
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
  details: AnalysisErrorOptions = {},
) =>
  parseLimitConstraint(
    operation,
    "file-size",
    decodeLimit(
      format,
      cause.message,
      { name: limit.parameter, maximum: limit.effective_value },
      { cause },
    ),
    {
      ...details,
      retryable: false,
      limit: { ...limit, ...selectedFileRequirement(cause) },
    },
  );

export const artifactFileSizeConstraintFor =
  (
    operation: string,
    format: string,
    readLimit: () => AnalysisParameterLimit,
  ) =>
  (cause: ArtifactReaderFailure) =>
    artifactFileSizeConstraint(operation, format, cause, readLimit());
