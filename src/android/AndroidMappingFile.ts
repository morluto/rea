import {
  artifactFileCancellationCause,
  artifactFilePrimaryFacts,
  ArtifactReaderFailure,
  projectStableArtifactFailure,
  projectSelectedArtifactFileFailure,
  selectedFileRequirement,
  stableArtifactInputOptions,
  readerIntegrityFailure,
  type ArtifactResourceScope,
  readStableArtifact,
} from "../resources/index.js";
import {
  androidMappingLimit,
  resolveAndroidMappingLimits,
  type AndroidMappingLimits,
  type AndroidMappingSource,
} from "../domain/android/androidMapping.js";
import { parseProguardMapping } from "../domain/android/proguardMapping.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisResourceConstraintError,
  AnalysisTimeoutError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { err, ok, type Result } from "../domain/result.js";
import { jadxOperationTimeoutGuidance } from "./JadxOperationTimeout.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { errorMessage } from "../kernel/errorMessage.js";

export interface AndroidMappingReadDeadline {
  readonly timeout: AbortSignal;
  readonly timeoutMs: number;
}

interface MappingRead {
  readonly path: string;
  readonly operation: string;
  readonly signal: AbortSignal;
  readonly deadline: AndroidMappingReadDeadline | undefined;
  readonly limits: AndroidMappingLimits;
}

const mappingInterruption = (
  read: MappingRead,
  cause: unknown,
): AnalysisError =>
  read.deadline?.timeout.aborted === true &&
  cause === read.deadline.timeout.reason
    ? new AnalysisTimeoutError(read.operation, read.deadline.timeoutMs, {
        cause,
        ...jadxOperationTimeoutGuidance(read.deadline.timeoutMs),
      })
    : cancelledBy(read.operation, carriedReason(cause));

const invalidMapping = (
  read: MappingRead,
  reason: "invalid_value" | "invalid_format",
  message: string,
  options?: ConstructorParameters<typeof AnalysisInputError>[1],
) =>
  new AnalysisInputError(read.operation, options, [
    { path: ["mapping_path"], reason, message },
  ]);

const readFailurePrimary = (
  cause: unknown,
  read: MappingRead,
): AnalysisError => {
  const facts = artifactFilePrimaryFacts(cause);
  const primary = facts.cause;
  const owned =
    facts.origin === "owned-or-classified" &&
    primary instanceof ArtifactReaderFailure
      ? primary
      : undefined;
  if (owned?.reason === "cancelled")
    return mappingInterruption(read, artifactFileCancellationCause(owned));
  if (owned?.reason === "limit")
    return new AnalysisResourceConstraintError(
      read.operation,
      "file-size",
      owned.message,
      { maximum_bytes: read.limits.file_bytes },
      {
        cause: owned,
        retryable: false,
        limit: androidMappingLimit(
          "mapping_limits.file_bytes",
          read.limits.file_bytes,
          selectedFileRequirement(owned).required_value,
        ),
      },
    );
  if (owned?.reason === "integrity")
    return readerIntegrityFailure(read.operation, read.path, owned);
  if (owned?.reason === "path")
    return invalidMapping(
      read,
      "invalid_value",
      owned.message,
      stableArtifactInputOptions(owned),
    );
  const selected = projectSelectedArtifactFileFailure(
    primary,
    read.operation,
    read.path,
    "mapping file",
    "mapping_path",
  );
  if (selected !== undefined) return selected;
  if (
    owned?.reason === "unavailable" &&
    owned.cleanup === undefined &&
    read.signal.aborted
  )
    return mappingInterruption(read, read.signal.reason);
  return new ProviderAdapterError("jadx", read.operation, {
    cause: primary,
    diagnostics: {
      mapping_path: read.path,
      reason: errorMessage(primary),
    },
  });
};

const readFailure = (cause: unknown, read: MappingRead): AnalysisError => {
  const primary = readFailurePrimary(cause, read);
  if (
    read.signal.aborted &&
    !(primary instanceof AnalysisCancelledError) &&
    !(primary instanceof AnalysisTimeoutError)
  )
    primary.retainSecondaryFailure(
      mappingInterruption(read, read.signal.reason),
    );
  return projectStableArtifactFailure(
    cause,
    primary,
    read.path,
    "jadx",
    read.operation,
  );
};

export interface AndroidMappingReadOptions {
  readonly limits?: AndroidMappingLimits | undefined;
  readonly cached?: AndroidMappingSource | undefined;
  readonly deadline?: AndroidMappingReadDeadline | undefined;
}

export const readAndroidMapping = async (
  path: string,
  operation: string,
  resources: ArtifactResourceScope,
  signal: AbortSignal,
  {
    limits = resolveAndroidMappingLimits(),
    cached,
    deadline,
  }: AndroidMappingReadOptions = {},
): Promise<Result<AndroidMappingSource, AnalysisError>> => {
  const read = { path, operation, signal, deadline, limits };
  let snapshot: Awaited<ReturnType<typeof readStableArtifact>>;
  try {
    snapshot = await resources.run(() =>
      readStableArtifact(path, limits.file_bytes, signal, undefined, resources),
    );
  } catch (cause: unknown) {
    return err(readFailure(cause, read));
  }
  const file = { path, sha256: snapshot.sha256, bytes: snapshot.bytes.length };
  if (
    cached?.file.sha256 === file.sha256 &&
    cached.file.bytes === file.bytes &&
    cached.limits.index_bytes === limits.index_bytes &&
    cached.limits.projection_bytes === limits.projection_bytes
  )
    return ok({ file, mapping: cached.mapping, limits });
  const malformed = (message: string) =>
    err(
      invalidMapping(read, "invalid_format", message, {
        diagnostics: { mapping_sha256: snapshot.sha256 },
      }),
    );
  let text: string;
  try {
    text = decodeStrictUtf8(snapshot.bytes, "strip-signature");
  } catch {
    return malformed(`Mapping file is not valid UTF-8: ${path}`);
  }
  const mapping = parseProguardMapping(text, {
    indexBytes: limits.index_bytes,
    projectionBytes: limits.projection_bytes,
  });
  if (!mapping.ok) {
    if (mapping.error.kind === "capacity") {
      const { cause, line } = mapping.error;
      const { detail, limit } = cause.failure;
      return err(
        new AnalysisResourceConstraintError(
          operation,
          limit.name === "projection" ? "transport" : "memory",
          detail,
          { limit_bytes: limit.maximum, line },
          {
            cause,
            diagnostics: { mapping_path: path, mapping_sha256: file.sha256 },
            retryable: false,
            limit: androidMappingLimit(
              limit.name === "projection"
                ? "mapping_limits.projection_bytes"
                : "mapping_limits.index_bytes",
              limit.maximum,
            ),
          },
        ),
      );
    }
    return malformed(`Mapping file has no R8/ProGuard class records: ${path}`);
  }
  return ok({ file, mapping: mapping.value, limits });
};
