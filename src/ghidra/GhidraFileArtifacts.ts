import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import { GhidraAdmissionError } from "./GhidraAdmissionError.js";
import type { Hash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import {
  type ArtifactResourceScope,
  ArtifactReaderFailure,
  assertArtifactReadActive,
  artifactFilePrimaryFacts,
  mapArtifactFileFailure,
  bindArtifactFileCleanup,
  withArtifactFileHandle,
  withArtifactRegularFile,
} from "../resources/index.js";
import {
  readStableFileBytes,
  RegularFileCapacityError,
} from "../filesystem/readStableFileBytes.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { fixedProducerInputAllowance } from "../domain/fixedAllowanceRemediation.js";
import {
  AnalysisAccessDeniedError,
  AnalysisArtifactChangedError,
  AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import {
  RegularFileChangedError,
  sameRegularFileState,
  type StableRegularFileDescriptor,
} from "../filesystem/RegularFile.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { ProviderFailureDialect } from "../providers/classifyProviderFailure.js";
import { errorMessage } from "../kernel/errorMessage.js";

export const readGhidraProfileArtifact = <Value>(
  path: string,
  maximumBytes: number,
  resources: ArtifactResourceScope,
  signal: AbortSignal | undefined,
  interpret: (bytes: Buffer) => Value,
): Promise<Value> =>
  withArtifactRegularFile(path, resources, signal, async ({ handle: file }) => {
    const bytes = await readStableFileBytes(file, path, maximumBytes, {
      symlinks: "reject",
      ...(signal === undefined ? {} : { signal }),
    });
    return interpret(bytes);
  });

export const updateGhidraRegularFileHash = async (
  { handle, initial }: StableRegularFileDescriptor,
  path: string,
  hash: Hash,
  buffer: Buffer,
  signal?: AbortSignal,
): Promise<void> => {
  for (let offset = 0; offset < initial.size;) {
    assertArtifactReadActive(signal);
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, initial.size - offset),
      offset,
    );
    if (bytesRead === 0) throw new RegularFileChangedError(path);
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (!sameRegularFileState(initial, await handle.stat()))
    throw new RegularFileChangedError(path);
};

export const writeGhidraProfileArtifact = async (
  path: string,
  bytes: Buffer | string,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<void> => {
  assertArtifactReadActive(signal);
  const file = await open(path, "wx", 0o600);
  await withArtifactFileHandle(path, file, resources, signal, (handle) =>
    handle.writeFile(bytes),
  );
};

const STREAM_COPY_BUFFER_BYTES = 256 * 1024;

export const copyGhidraRegularFile = async (
  sourcePath: string,
  destinationPath: string,
  resources: ArtifactResourceScope,
  options: {
    readonly signal?: AbortSignal | undefined;
    readonly buffer?: Buffer | undefined;
    readonly hash?: Hash | undefined;
    readonly sync?: boolean | undefined;
    readonly onOpenedSource?: ((initialSize: number) => void) | undefined;
  } = {},
): Promise<void> => {
  const { signal, hash, sync, onOpenedSource } = options;
  const scratch =
    options.buffer ?? Buffer.allocUnsafe(STREAM_COPY_BUFFER_BYTES);
  await withArtifactRegularFile(
    sourcePath,
    resources,
    signal,
    async ({ handle: srcHandle, initial }) => {
      onOpenedSource?.(initial.size);
      assertArtifactReadActive(signal);
      const destHandle = await open(
        destinationPath,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_WRONLY |
          (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      await withArtifactFileHandle(
        destinationPath,
        destHandle,
        resources,
        signal,
        async (dest) => {
          for (let offset = 0; offset < initial.size;) {
            assertArtifactReadActive(signal);
            const { bytesRead } = await srcHandle.read(
              scratch,
              0,
              Math.min(scratch.length, initial.size - offset),
              offset,
            );
            if (bytesRead === 0) throw new RegularFileChangedError(sourcePath);
            hash?.update(scratch.subarray(0, bytesRead));
            for (let written = 0; written < bytesRead;) {
              assertArtifactReadActive(signal);
              const { bytesWritten } = await dest.write(
                scratch,
                written,
                bytesRead - written,
                offset + written,
              );
              if (bytesWritten === 0)
                throw new Error(
                  `Short write copying artifact to ${destinationPath}`,
                );
              written += bytesWritten;
            }
            offset += bytesRead;
          }
          assertArtifactReadActive(signal);
          if (!sameRegularFileState(initial, await srcHandle.stat()))
            throw new RegularFileChangedError(sourcePath);
          if (sync) {
            assertArtifactReadActive(signal);
            await dest.sync();
          }
        },
      );
    },
    "reject",
  );
};

const profileReadAllowance = (maximumBytes: number) =>
  fixedProducerInputAllowance(
    maximumBytes,
    "the Ghidra profile file size limit",
  );

const ghidraPhysicalFailure = (
  primary: unknown,
  operation: string,
  diagnostics: Readonly<Record<string, JsonValue>>,
  readAllowance: typeof profileReadAllowance,
): unknown => {
  if (primary instanceof RegularFileCapacityError)
    return new AnalysisResourceConstraintError(
      operation,
      "file-size",
      primary.message,
      {
        maximum_bytes: primary.maximumBytes,
        observed_bytes: primary.observedBytes.toString(),
      },
      { cause: primary, diagnostics, ...readAllowance(primary.maximumBytes) },
    );
  if (primary instanceof RegularFileChangedError)
    return new AnalysisArtifactChangedError(
      operation,
      primary.path,
      primary.message,
      { cause: primary, diagnostics },
    );
  if (
    primary instanceof Error &&
    "code" in primary &&
    (primary.code === "EACCES" || primary.code === "EPERM")
  ) {
    const path =
      "path" in primary && typeof primary.path === "string"
        ? primary.path
        : diagnostics.path;
    if (typeof path === "string")
      return new AnalysisAccessDeniedError(operation, path, primary.code, {
        cause: primary,
        diagnostics,
      });
  }
  return primary;
};

export const ghidraFileDialect = (
  operation: string,
  diagnostics: Readonly<Record<string, JsonValue>> = {},
  readAllowance = profileReadAllowance,
): ProviderFailureDialect => ({
  providerId: "ghidra",
  operation,
  diagnostics,
  recognise: (cause) => {
    const mapped = mapArtifactFileFailure(cause, (primary) =>
      ghidraPhysicalFailure(primary, operation, diagnostics, readAllowance),
    );
    const { cause: primary, origin } = artifactFilePrimaryFacts(mapped);
    if (origin !== "owned-or-classified" || !(primary instanceof AnalysisError))
      return undefined;
    const cleanup =
      mapped instanceof ArtifactReaderFailure ? mapped.cleanup : undefined;
    if (cleanup === undefined) return primary;
    const failure = new ProviderCleanupError(
      "ghidra",
      cleanup.resources,
      { reason: cleanup.reason },
      { cause: mapped },
    );
    bindArtifactFileCleanup(mapped, failure);
    return analysisErrorWithCleanupDependencies(primary, failure, operation);
  },
  unclassified: (cause, details) => {
    const { cause: primary } = artifactFilePrimaryFacts(cause);
    const admission =
      primary instanceof GhidraAdmissionError ? primary : undefined;
    const reason = admission?.code ?? errorMessage(primary);
    const systemCode =
      admission === undefined ? systemCodeFromError(primary) : undefined;
    return new ProviderAdapterError("ghidra", operation, {
      ...details,
      cause,
      diagnostics: {
        ...admission?.detail,
        ...diagnostics,
        ...(admission === undefined ? {} : { code: admission.code }),
        ...(systemCode === undefined ? {} : { system_code: systemCode }),
        ...(primary instanceof Error &&
        "syscall" in primary &&
        typeof primary.syscall === "string"
          ? { syscall: primary.syscall }
          : {}),
        reason,
      },
      userMessage: reason,
    });
  },
});
