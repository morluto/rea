import { isAborted } from "../domain/analysisErrorCore.js";
import {
  ArtifactReaderFailure,
  malformedArtifact,
} from "../resources/index.js";
import { InternalInvariantError } from "../domain/internalInvariant.js";

export const asarCancellationFailure = (
  reason: unknown,
): ArtifactReaderFailure =>
  new ArtifactReaderFailure("cancelled", "ASAR operation cancelled", {
    cause: reason,
  });

export const assertAsarReadActive = (signal?: AbortSignal): void => {
  if (isAborted(signal)) throw asarCancellationFailure(signal.reason);
};

export const asarFailure = (
  path: string,
  operation: string,
  cause: unknown,
): ArtifactReaderFailure => {
  if (cause instanceof ArtifactReaderFailure) return cause;
  if (cause instanceof InternalInvariantError) throw cause;
  if (isFilesystemFailure(cause))
    return new ArtifactReaderFailure(
      "io",
      `Could not ${operation} ASAR at ${path}: ${cause.message}`,
      { cause },
    );
  return malformedArtifact(
    "asar",
    `Malformed ASAR during ${operation}: ${path}`,
    {
      cause,
    },
  );
};

const isFilesystemFailure = (
  cause: unknown,
): cause is NodeJS.ErrnoException & Error =>
  cause instanceof Error &&
  "errno" in cause &&
  typeof cause.errno === "number" &&
  "syscall" in cause &&
  typeof cause.syscall === "string";
