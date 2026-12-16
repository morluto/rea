import {
  ArtifactReaderFailure,
  type CleanupFailedRead,
  ArtifactFileCleanupFailure,
  artifactFileCancellationCause,
  artifactFileCompletion,
  artifactFilePrimaryFacts,
  bindArtifactFileCleanup,
  projectSelectedArtifactFileFailure,
  stableArtifactInputFailure,
  type RequestField,
  readerIntegrityFailure,
  completedStableArtifactObservation,
  type CompletedStableArtifact,
  projectStableArtifactFailure,
} from "../resources/index.js";
import {
  AnalysisError,
  type AnalysisCapturedOutput,
  type AnalysisErrorOptions,
  type AnalysisPartialObservation,
} from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupFailure } from "../domain/analysisErrorCleanup.js";
import { cancelledBy, carriedReason } from "../domain/analysisErrorCore.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  classifyLaunchFailure,
  classifyProviderOutcome,
  type ProviderOutcomeContext,
} from "../process/classifyProviderOutcome.js";
import { OwnedCommandFailure } from "../process/OwnedCommand.js";
import {
  providerOutcomeOf,
  type ProviderOutcome,
} from "../process/ProviderOutcome.js";

import {
  offlineArtifactFailureDialect,
  type OfflineArtifactDialectOptions,
} from "./offlineArtifactFailure.js";

export interface ProviderFileDialect {
  readonly path: string;
  readonly description: string;
  readonly field?: RequestField;
  readonly fileSize?: (
    cause: ArtifactReaderFailure,
    details: AnalysisErrorOptions,
  ) => AnalysisError;
  readonly retainCompletedIdentity?: boolean;
}

export interface ProviderFailureDialect {
  readonly providerId: string;
  readonly operation: string;
  readonly phase?: "close";
  readonly attribute?: (failure: AnalysisError) => AnalysisError;
  readonly recognise?: (
    cause: unknown,
    details: AnalysisErrorOptions,
  ) => AnalysisError | undefined;
  readonly command?: (
    outcome: ProviderOutcome,
  ) => Omit<ProviderOutcomeContext, "providerId">;
  readonly commandCleanup?: (
    failure: CleanupFailedCommand,
    primary: AnalysisError,
    outcome: ProviderOutcome,
  ) => AnalysisError;
  readonly file?: ProviderFileDialect;
  readonly interruption?: (
    details: Omit<AnalysisErrorOptions, "cause">,
  ) => AnalysisError | undefined;
  readonly readCleanup?: (
    read: CleanupFailedRead,
    primary: AnalysisError | undefined,
  ) => AnalysisError;
  readonly diagnostics?: Readonly<Record<string, JsonValue>>;
  readonly observedOutput?: AnalysisCapturedOutput | undefined;
  readonly unclassified: (
    cause: unknown,
    details: AnalysisErrorOptions,
  ) => AnalysisError;
}

type CleanupFailedCommand = OwnedCommandFailure & {
  readonly cleanupFailure: string;
};

const cleanupFailedRead = (cause: unknown): cause is CleanupFailedRead =>
  cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined;

const readCancellation = (
  reason: unknown,
  read: ArtifactReaderFailure,
  dialect: ProviderFailureDialect,
  details: Omit<AnalysisErrorOptions, "cause"> = {},
): AnalysisError => {
  const reported = {
    ...details,
    ...(read.partialObservation === undefined
      ? {}
      : { partialObservation: read.partialObservation }),
    ...(dialect.observedOutput === undefined
      ? {}
      : { capturedOutput: dialect.observedOutput }),
    ...(dialect.diagnostics === undefined
      ? {}
      : { diagnostics: { ...details.diagnostics, ...dialect.diagnostics } }),
  };
  return (
    dialect.interruption?.(reported) ??
    cancelledBy(dialect.operation, carriedReason(reason), reported)
  );
};

const readPrimary = (
  read: CleanupFailedRead,
  dialect: ProviderFailureDialect,
): AnalysisError | undefined => {
  if (read instanceof ArtifactFileCleanupFailure) {
    const outcome = read.fileCleanupFailure.outcome;
    if (outcome.kind === "failed")
      return classifyProviderFailure(outcome.cause, dialect);
    const cancellation = artifactFileCompletion(read)?.cancellation;
    if (cancellation !== undefined)
      return readCancellation(cancellation.reason, read, dialect);
  }
  return read.reason === "cancelled"
    ? readCancellation(artifactFileCancellationCause(read), read, dialect)
    : undefined;
};

const cleanupFailed = (cause: unknown): cause is CleanupFailedCommand =>
  cause instanceof OwnedCommandFailure && cause.cleanupFailure !== null;

const commandFailure = (
  cause: unknown,
  outcome: ProviderOutcome,
  dialect: ProviderFailureDialect,
  command: NonNullable<ProviderFailureDialect["command"]>,
): AnalysisError => {
  const context = { providerId: dialect.providerId, ...command(outcome) };
  if (!cleanupFailed(cause)) return classifyProviderOutcome(outcome, context);
  if (dialect.commandCleanup === undefined)
    return analysisErrorWithCleanupFailure(
      classifyProviderOutcome(outcome, context),
      new ProviderCleanupError(
        dialect.providerId,
        cause.resources,
        { reason: cause.cleanupFailure },
        { operation: dialect.operation, cause },
      ),
      dialect.operation,
    );
  const primary = classifyProviderOutcome(
    { ...outcome, output: undefined },
    context,
  );
  return dialect.commandCleanup(cause, primary, outcome);
};

const fileFailure = (
  cause: unknown,
  dialect: ProviderFailureDialect,
  details: AnalysisErrorOptions,
): AnalysisError | undefined => {
  const { operation, file } = dialect;
  const { cause: physical, origin } = artifactFilePrimaryFacts(cause);
  if (
    origin === "owned-or-classified" &&
    physical instanceof ArtifactReaderFailure
  ) {
    if (physical.reason === "cancelled") {
      const { cause: _reader, ...cancellationDetails } = details;
      return readCancellation(
        artifactFileCancellationCause(physical),
        physical,
        dialect,
        cancellationDetails,
      );
    }
    if (file === undefined) return undefined;
    if (physical.reason === "integrity")
      return readerIntegrityFailure(operation, file.path, physical, {
        ...details,
        cause,
      });
    if (physical.reason === "limit" && physical.boundary === "file-size")
      return file.fileSize?.(physical, { ...details, cause });
    if (physical.reason === "path")
      return stableArtifactInputFailure(
        physical,
        operation,
        file.field,
        details,
      );
    return undefined;
  }
  return file === undefined
    ? undefined
    : projectSelectedArtifactFileFailure(
        physical,
        operation,
        file.path,
        file.description,
        file.field,
        details,
      );
};

export const classifyProviderFailure = (
  cause: unknown,
  dialect: ProviderFailureDialect,
): AnalysisError => {
  if (cause instanceof AnalysisError)
    return dialect.attribute?.(cause) ?? cause;
  if (dialect.phase === "close") return dialect.unclassified(cause, {});
  const outcome = providerOutcomeOf(cause);
  if (outcome !== undefined && dialect.command !== undefined)
    return commandFailure(cause, outcome, dialect, dialect.command);
  if (outcome?.kind === "launch-failed")
    return classifyLaunchFailure(outcome.failure, {
      providerId: dialect.providerId,
      operation: dialect.operation,
      details: { cause },
    });
  const { file } = dialect;
  const observation =
    file?.retainCompletedIdentity === true
      ? completedStableArtifactObservation(cause, file.path)
      : undefined;
  if (dialect.readCleanup !== undefined && cleanupFailedRead(cause)) {
    if (observation !== undefined) cause.retainPartialObservation(observation);
    return dialect.readCleanup(cause, readPrimary(cause, dialect));
  }
  const details: AnalysisErrorOptions =
    cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined
      ? { cleanup: cause.cleanup }
      : {};
  const failure =
    dialect.recognise?.(cause, details) ??
    fileFailure(cause, dialect, details) ??
    dialect.unclassified(cause, details);
  if (observation !== undefined) failure.retainPartialObservation(observation);
  bindArtifactFileCleanup(cause, failure);
  return failure;
};

export const projectOfflineArtifactFailure = (
  cause: unknown,
  options: OfflineArtifactDialectOptions,
  snapshot?: CompletedStableArtifact,
  observation?: AnalysisPartialObservation,
): AnalysisError => {
  const facts = artifactFilePrimaryFacts(cause);
  const primary = classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, options),
  );
  if (observation !== undefined) primary.retainPartialObservation(observation);
  return projectStableArtifactFailure(
    cause,
    primary,
    options.path,
    options.providerId,
    options.operation,
    snapshot,
  );
};
