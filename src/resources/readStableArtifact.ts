import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import {
  resolvedRegularFile,
  sameRegularFileState,
} from "../filesystem/RegularFile.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import type { ByteSource, PrefixedByteSource } from "../domain/byteSource.js";
import { invariantViolation } from "../domain/internalInvariant.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import {
  assertArtifactReadLength,
  ArtifactReaderFailure,
} from "./ArtifactReader.js";
import { budgetArtifactReads } from "./artifactReadBudget.js";
import type { ArtifactReadBudget } from "../domain/artifactReadBudget.js";
import type { ArtifactResourceScope } from "./ArtifactResourceScope.js";
import {
  artifactFileCompletion,
  artifactSelectedPathErrno,
  withArtifactFileHandle,
  assertArtifactReadActive,
} from "./ArtifactFileOperation.js";

export interface StableArtifactSnapshot {
  readonly bytes: Buffer;
  readonly sha256: string;
}

export const completedStableArtifact = (
  cause: unknown,
): StableArtifactSnapshot | undefined => {
  const value = artifactFileCompletion(cause)?.value;
  if (
    value === null ||
    typeof value !== "object" ||
    !("bytes" in value) ||
    !Buffer.isBuffer(value.bytes) ||
    !("sha256" in value) ||
    typeof value.sha256 !== "string"
  )
    return undefined;
  return { bytes: value.bytes, sha256: value.sha256 };
};

export const completedStableArtifactStream = (
  cause: unknown,
): StableArtifactStream | undefined => {
  const value = artifactFileCompletion(cause)?.value;
  if (
    value === null ||
    typeof value !== "object" ||
    !("sha256" in value) ||
    typeof value.sha256 !== "string" ||
    !("size" in value) ||
    typeof value.size !== "number" ||
    !Number.isSafeInteger(value.size) ||
    value.size < 0 ||
    !("prefix" in value) ||
    !Buffer.isBuffer(value.prefix)
  )
    return undefined;
  return { sha256: value.sha256, size: value.size, prefix: value.prefix };
};

export const completedStableArtifactIdentity = (
  cause: unknown,
): { readonly sha256: string; readonly bytes: number } | undefined => {
  const snapshot = completedStableArtifact(cause);
  if (snapshot !== undefined)
    return { sha256: snapshot.sha256, bytes: snapshot.bytes.length };
  const stream = completedStableArtifactStream(cause);
  return stream === undefined
    ? undefined
    : { sha256: stream.sha256, bytes: stream.size };
};

export interface StableArtifactFileSystem {
  lstat(path: string): Promise<BigIntStats>;
  open(path: string, flags: number, mode?: number): Promise<FileHandle>;
  realpath?(path: string): Promise<string>;
}

const FILE_SYSTEM: StableArtifactFileSystem = {
  lstat: (path) => lstat(path, { bigint: true }),
  open,
  realpath,
};

const afterValidation = async <T>(
  path: string,
  stage: string,
  read: () => Promise<T>,
): Promise<T> => {
  try {
    return await read();
  } catch (cause) {
    if (artifactSelectedPathErrno(cause) !== undefined)
      throw new ArtifactReaderFailure(
        "integrity",
        `Artifact changed ${stage}: ${path}`,
        { cause, integrityCheck: "container-identity" },
      );
    throw cause;
  }
};

const verifyStableArtifactRead = async (
  path: string,
  fileSystem: StableArtifactFileSystem,
  file: FileHandle,
  initial: BigIntStats,
  count: number,
): Promise<void> => {
  const after = await file.stat({ bigint: true });
  const current = await afterValidation(path, "during read", () =>
    fileSystem.lstat(path),
  );
  if (
    [after, current].some((stat) => !sameRegularFileState(initial, stat)) ||
    BigInt(count) !== initial.size
  )
    throw new ArtifactReaderFailure(
      "integrity",
      `Artifact changed during read: ${path}`,
      { integrityCheck: "container-identity" },
    );
};

const DEFAULT_STREAM_CHUNK_BYTES = 65536;
const SNAPSHOT_READ_CHUNK_BYTES = 1048576;
const EOF_PROBE_BYTES = 4096;

export const readStableArtifact = (
  path: string,
  maximumBytes: number,
  signal?: AbortSignal,
  fileSystem: StableArtifactFileSystem = FILE_SYSTEM,
  resourceScope?: ArtifactResourceScope,
  onValidatedState?: (state: BigIntStats) => void,
): Promise<StableArtifactSnapshot> =>
  readStableArtifactChunks({
    path,
    maximumBytes,
    chunkBytes: SNAPSHOT_READ_CHUNK_BYTES,
    signal,
    fileSystem,
    resourceScope,
    retainBytes: (size) => size,
    onChunk: undefined,
    complete: (bytes, sha256, _size, state) => {
      onValidatedState?.(state);
      return { bytes, sha256 };
    },
  });

export interface StableArtifactStream {
  readonly sha256: string;
  readonly size: number;
  readonly prefix: Buffer;
}

interface StableArtifactChunkOptions {
  readonly retainBytes: (size: number) => number;
  readonly chunkBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fileSystem?: StableArtifactFileSystem;
  readonly resourceScope?: ArtifactResourceScope | undefined;
}

export interface StableArtifactStreamOptions extends StableArtifactChunkOptions {
  readonly onChunk: (chunk: Buffer) => void | Promise<void>;
}

export const streamStableArtifact = async (
  path: string,
  maximumBytes: number,
  options: StableArtifactStreamOptions,
): Promise<StableArtifactStream> => {
  const chunkBytes = options.chunkBytes ?? DEFAULT_STREAM_CHUNK_BYTES;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0)
    throw invariantViolation(
      `Artifact read chunk size must be a positive integer: ${String(chunkBytes)}`,
    );
  return readStableArtifactChunks({
    path,
    maximumBytes,
    chunkBytes,
    signal: options.signal,
    fileSystem: options.fileSystem ?? FILE_SYSTEM,
    resourceScope: options.resourceScope,
    retainBytes: options.retainBytes,
    onChunk: options.onChunk,
    complete: (prefix, sha256, size) => ({ sha256, size, prefix }),
  });
};

export interface StableArtifactHandle {
  readonly sha256: string;
  readonly size: number;
  readonly prefix: Buffer;
  readonly readRange: (offset: number, length: number) => Promise<Buffer>;
  readonly admit?: (length: number) => void;
}

export const readAdmittedRange = async (
  format: string,
  source: Pick<StableArtifactHandle, "readRange">,
  offset: number,
  length: number,
): Promise<Buffer> => {
  const bytes = await source.readRange(offset, length);
  assertArtifactReadLength(format, offset, length, bytes.length);
  return bytes;
};

export function admittedByteSource(
  format: string,
  source: PrefixedByteSource,
): PrefixedByteSource;
export function admittedByteSource(
  format: string,
  source: ByteSource,
): ByteSource;
export function admittedByteSource(
  format: string,
  source: ByteSource,
): ByteSource {
  return {
    size: source.size,
    ...(source.prefix === undefined ? {} : { prefix: source.prefix }),
    readRange: (offset, length) =>
      readAdmittedRange(format, source, offset, length),
  };
}

export interface StableArtifactHandleOptions<
  Value = unknown,
> extends StableArtifactChunkOptions {
  readonly onIdentity?: (identity: {
    readonly sha256: string;
    readonly bytes: number;
  }) => void;
  readonly onVerifiedResult?: (value: Value) => void;
  readonly readBudget?: ArtifactReadBudget | undefined;
}

export const withStableArtifactHandle = async <Value>(
  path: string,
  maximumBytes: number,
  options: StableArtifactHandleOptions<Value>,
  useFile: (handle: StableArtifactHandle) => Promise<Value>,
): Promise<Value> => {
  const chunkBytes = options.chunkBytes ?? DEFAULT_STREAM_CHUNK_BYTES;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0)
    throw invariantViolation(
      `Artifact read chunk size must be a positive integer: ${String(chunkBytes)}`,
    );
  const fileSystem = options.fileSystem ?? FILE_SYSTEM;
  return readStableArtifactChunks({
    path,
    maximumBytes,
    chunkBytes,
    signal: options.signal,
    fileSystem,
    resourceScope: options.resourceScope,
    retainBytes: options.retainBytes,
    onChunk: undefined,
    complete: async (prefix, sha256, size, initial, file) => {
      options.onIdentity?.({ sha256, bytes: size });
      const verifyState = () =>
        verifyStableArtifactRead(path, fileSystem, file, initial, size);
      const handle: StableArtifactHandle = {
        sha256,
        size,
        prefix,
        readRange: (offset, length) =>
          readFileHandleRange(file, offset, length, () =>
            assertArtifactReadActive(options.signal),
          ),
      };
      const value = await useFile(
        options.readBudget === undefined
          ? handle
          : budgetArtifactReads(handle, options.readBudget),
      ).catch(async (cause: unknown) => {
        if (
          (cause instanceof ParseFailureError && cause.kind !== "limit") ||
          (cause instanceof ArtifactReaderFailure &&
            cause.parseFailure !== undefined)
        )
          await verifyState();
        throw cause;
      });
      await verifyState();
      options.onVerifiedResult?.(value);
      return value;
    },
  });
};

const readStableArtifactChunks = async <Value>(options: {
  readonly path: string;
  readonly maximumBytes: number;
  readonly chunkBytes: number;
  readonly signal: AbortSignal | undefined;
  readonly fileSystem: StableArtifactFileSystem;
  readonly resourceScope: ArtifactResourceScope | undefined;
  readonly retainBytes: (size: number) => number;
  readonly onChunk: ((chunk: Buffer) => void | Promise<void>) | undefined;
  readonly complete: (
    retained: Buffer,
    sha256: string,
    size: number,
    state: BigIntStats,
    file: FileHandle,
  ) => Value | Promise<Value>;
}): Promise<Value> => {
  const {
    path,
    maximumBytes,
    chunkBytes,
    signal,
    fileSystem,
    resourceScope,
    retainBytes,
    onChunk,
    complete,
  } = options;
  assertArtifactReadActive(signal);
  const before = await fileSystem.lstat(path);
  if (!before.isFile() || before.isSymbolicLink())
    throw new ArtifactReaderFailure(
      "path",
      `Expected a regular file without a symlink: ${path}`,
      before.isSymbolicLink()
        ? { resolvedPath: await resolvedRegularFile(path, fileSystem) }
        : {},
    );
  const maximumSize = BigInt(maximumBytes);
  if (before.size > maximumSize)
    throw new ArtifactReaderFailure(
      "limit",
      `Selected artifact exceeds ${String(maximumBytes)} bytes: ${path}`,
      { boundary: "file-size", observedBytes: before.size },
    );
  const file = await afterValidation(path, "before open", () =>
    fileSystem.open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ),
  );
  return withArtifactFileHandle(
    path,
    file,
    resourceScope,
    signal,
    async (file) => {
      const initial = await file.stat({ bigint: true });
      if (
        !initial.isFile() ||
        initial.dev !== before.dev ||
        initial.ino !== before.ino
      )
        throw new ArtifactReaderFailure(
          "integrity",
          `Artifact changed before open: ${path}`,
          { integrityCheck: "container-identity" },
        );
      assertArtifactReadActive(signal);
      // A raced descriptor size must not allocate beyond the selected budget.
      // These private bytes are published only after the exact count and both
      // file identities below validate, so an incomplete read exposes no tail.
      const admitted = Number(
        initial.size > maximumSize ? maximumSize : initial.size,
      );
      const bytes = Buffer.allocUnsafe(
        Math.max(0, Math.min(admitted, retainBytes(admitted))),
      );
      let overflow: Buffer | undefined;
      let eofProbe: Buffer | undefined;
      const hash = createHash("sha256");
      let count = 0;
      for (;;) {
        assertArtifactReadActive(signal);
        const inside = count < bytes.length;
        let target: Buffer;
        let offset: number;
        if (inside) {
          target = bytes;
          offset = count;
        } else {
          offset = 0;
          if (overflow !== undefined) {
            target = overflow;
          } else if (count < admitted) {
            overflow = Buffer.allocUnsafe(
              Math.min(chunkBytes, Math.max(EOF_PROBE_BYTES, admitted - count)),
            );
            target = overflow;
          } else {
            eofProbe ??= Buffer.allocUnsafe(
              Math.min(chunkBytes, EOF_PROBE_BYTES),
            );
            target = eofProbe;
          }
        }
        const wanted = Math.min(chunkBytes, target.length - offset);
        const { bytesRead } = await file.read(target, offset, wanted, count);
        if (bytesRead === 0) break;
        assertArtifactReadActive(signal);
        if (
          !Number.isSafeInteger(bytesRead) ||
          bytesRead < 0 ||
          bytesRead > wanted
        )
          throw new ArtifactReaderFailure(
            "io",
            `Artifact descriptor returned an invalid byte count: ${path}`,
          );
        count += bytesRead;
        if (count > maximumBytes)
          throw new ArtifactReaderFailure(
            "limit",
            `Selected artifact grew beyond its byte limit: ${path}`,
            { boundary: "file-size" },
          );
        const chunk = target.subarray(offset, offset + bytesRead);
        hash.update(chunk);
        if (onChunk !== undefined) await onChunk(chunk);
      }
      await verifyStableArtifactRead(path, fileSystem, file, initial, count);
      assertArtifactReadActive(signal);
      return complete(bytes, hash.digest("hex"), count, initial, file);
    },
  );
};

export const assertStableArtifactState = async (
  path: string,
  expected: BigIntStats,
  signal?: AbortSignal,
): Promise<void> => {
  assertArtifactReadActive(signal);
  const current = await afterValidation(path, "before cached inspection", () =>
    lstat(path, { bigint: true }),
  );
  if (!sameRegularFileState(expected, current))
    throw new ArtifactReaderFailure(
      "integrity",
      `Artifact changed since acquisition: ${path}`,
      { integrityCheck: "container-identity" },
    );
  assertArtifactReadActive(signal);
};
