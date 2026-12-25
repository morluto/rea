import { getHeapStatistics } from "node:v8";
import {
  artifactFileCancellationError,
  artifactFilePrimaryFacts,
  ArtifactReaderFailure,
  type ArtifactResourceScope,
  projectSelectedArtifactFileFailure,
  readStableArtifact,
  projectStableArtifactFailure,
  stableArtifactInputOptions,
  readerIntegrityFailure,
} from "../../resources/index.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  type AnalysisInputErrorOptions,
  AnalysisResourceConstraintError,
  cancelledBy,
  measuredHeapConstraint,
} from "../../domain/analysisErrorCore.js";
import { ArtifactOperationError } from "../../domain/artifactOperationError.js";
import {
  API_CONTRACT_OPERATION as operation,
  API_CONTRACT_PROVIDER,
  type ApiContractArtifact,
} from "../../domain/apiContract/apiContract.js";
import { apiContractFileBytesLimit } from "../../domain/apiContract/apiContractQuery.js";
import { err, ok, type Result } from "../../domain/result.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";

import { nativeJsonParseRequiredBytes } from "../JsonInputFile.js";

interface ContractDocumentInput {
  readonly path: string;
  readonly max_file_bytes: number;
  readonly parameter?: "path" | "operations_path";
}
export const apiContractFormatFailure = (
  message: string,
  options: AnalysisInputErrorOptions = { cause: undefined },
  parameter = "path",
) =>
  new AnalysisInputError(operation, options, [
    { path: [parameter], reason: "invalid_format", message },
  ]);

const readFailure = (
  failure: unknown,
  input: ContractDocumentInput,
): AnalysisError => {
  const { cause, origin } = artifactFilePrimaryFacts(failure);
  if (
    origin === "owned-or-classified" &&
    cause instanceof ArtifactReaderFailure
  ) {
    if (cause.reason === "cancelled")
      return artifactFileCancellationError(operation, cause);
    if (cause.reason === "integrity")
      return readerIntegrityFailure(operation, input.path, cause);
    if (cause.reason === "limit")
      return new AnalysisResourceConstraintError(
        operation,
        cause.boundary ?? "file-size",
        cause.message,
        { max_file_bytes: input.max_file_bytes },
        {
          cause,
          retryable: false,
          ...(cause.boundary === undefined || cause.boundary === "file-size"
            ? {
                limit: apiContractFileBytesLimit(
                  input.max_file_bytes,
                  cause.observedBytes !== undefined &&
                    cause.observedBytes <= BigInt(Number.MAX_SAFE_INTEGER)
                    ? Number(cause.observedBytes)
                    : undefined,
                ),
              }
            : {
                measuredExhaustion: true,
                remediationAction:
                  "Reduce the API contract document size or inspect a smaller file before retrying.",
              }),
        },
      );
    if (cause.reason === "path")
      return apiContractFormatFailure(
        `${cause.message} (${input.path})`,
        stableArtifactInputOptions(cause),
        input.parameter,
      );
  }
  return (
    projectSelectedArtifactFileFailure(
      cause,
      operation,
      input.path,
      "API document",
      input.parameter,
    ) ??
    new ArtifactOperationError(
      operation,
      "io",
      undefined,
      "API document read failed.",
      { cause },
    )
  );
};

export const readApiContract = async (
  input: ContractDocumentInput,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
) => {
  try {
    const { bytes, sha256 } = await resources.run(
      () =>
        readStableArtifact(
          input.path,
          input.max_file_bytes,
          signal,
          undefined,
          resources,
        ),
      signal,
    );
    const artifact: ApiContractArtifact = {
      path: input.path,
      sha256,
      bytes: bytes.length,
    };
    return ok({ bytes, artifact });
  } catch (cause: unknown) {
    return err(
      projectStableArtifactFailure(
        cause,
        readFailure(cause, input),
        input.path,
        API_CONTRACT_PROVIDER.id,
        operation,
      ),
    );
  }
};

export const decodeApiContractSnapshot = async <Value>(
  signal: AbortSignal | undefined,
  decode: () => Result<Value, AnalysisError>,
): Promise<Result<Value, AnalysisError>> => {
  if (signal !== undefined && !signal.aborted) await dispatchQueuedInterrupts();
  return signal?.aborted ? err(cancelledBy(operation, signal)) : decode();
};

export const apiContractParseMemoryFailure = (
  inputBytes: number,
  reason: string,
  remediationAction: string,
): AnalysisResourceConstraintError | undefined => {
  const required = nativeJsonParseRequiredBytes(inputBytes);
  const available = getHeapStatistics().total_available_size;
  if (required > available) {
    return measuredHeapConstraint(
      operation,
      reason,
      {
        input_bytes: inputBytes,
        required_bytes: required,
        available_heap_bytes: available,
      },
      remediationAction,
    );
  }
  return undefined;
};
