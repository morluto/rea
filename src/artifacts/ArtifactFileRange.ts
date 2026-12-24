import type { FileHandle } from "node:fs/promises";
import { readByteSourceSlice, type ByteSource } from "../domain/byteSource.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import {
  ArtifactReaderFailure,
  assertArtifactReadActive,
  malformedArtifact,
  truncatedArtifact,
} from "../resources/index.js";
import { invariantViolation } from "../domain/internalInvariant.js";
import { isSafeByteRange } from "../kernel/isSafeByteRange.js";

export interface PositionedReader {
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ readonly bytesRead: number }>;
}

export const assertArtifactFileRange = (
  format: string,
  position: number,
  length: number,
  end: number,
): void => {
  if (!Number.isSafeInteger(end) || end < 0)
    throw invariantViolation(
      `Artifact source end is not a byte count: ${String(end)}`,
    );
  if (!isSafeByteRange(position, length))
    throw malformedArtifact(
      format,
      `Artifact read range is not a byte range: ${String(position)}+${String(length)}`,
    );
  if (length > end - position)
    throw truncatedArtifact(format, "Artifact read exceeds its source range", {
      offset: position,
      availableBytes: Math.max(0, end - position),
      requiredBytes: length,
    });
};

export const readArtifactFileBytes = async (
  format: string,
  handle: PositionedReader,
  position: number,
  length: number,
  end: number,
  signal?: AbortSignal,
  destination?: Buffer,
): Promise<Buffer> => {
  assertArtifactFileRange(format, position, length, end);
  if (destination !== undefined && destination.length !== length)
    throw invariantViolation(
      `Artifact read destination has ${String(destination.length)} bytes for a ${String(length)}-byte range`,
    );
  const buffer = destination ?? Buffer.alloc(length);
  let consumed = 0;
  while (consumed < length) {
    assertArtifactReadActive(signal);
    const { bytesRead } = await handle.read(
      buffer,
      consumed,
      length - consumed,
      position + consumed,
    );
    assertArtifactReadActive(signal);
    if (bytesRead === 0)
      throw new ArtifactReaderFailure(
        "integrity",
        "Artifact source ended before its admitted extent",
        { integrityCheck: "read-coverage" },
      );
    consumed += bytesRead;
  }
  return buffer;
};

export const createExactArtifactRead =
  (
    format: string,
    handle: Pick<FileHandle, "read">,
    end: number,
    signal?: AbortSignal,
  ) =>
  (offset: number, length: number, destination?: Buffer): Promise<Buffer> =>
    readArtifactFileBytes(
      format,
      handle,
      offset,
      length,
      end,
      signal,
      destination,
    );

export const createBoundedArtifactRead =
  (
    format: string,
    handle: Pick<FileHandle, "read">,
    end: number,
    signal?: AbortSignal,
  ) =>
  (offset: number, length: number): Promise<Buffer> =>
    offset >= end
      ? Promise.resolve(Buffer.alloc(0))
      : readArtifactFileBytes(
          format,
          handle,
          offset,
          Math.min(length, end - offset),
          end,
          signal,
        );

export const artifactFileByteSource = (
  handle: Pick<FileHandle, "read">,
  size: number,
  signal?: AbortSignal,
  prefix?: Uint8Array,
): ByteSource => ({
  size,
  ...(prefix === undefined
    ? {}
    : {
        prefix: Buffer.from(
          prefix.buffer,
          prefix.byteOffset,
          prefix.byteLength,
        ),
      }),
  readRange: (offset, length) =>
    readFileHandleRange(handle, offset, length, () =>
      assertArtifactReadActive(signal),
    ),
});

export const readExactArtifactSource = async (
  format: string,
  source: ByteSource,
  offset: number,
  length: number,
  end: number,
  signal?: AbortSignal,
): Promise<Buffer> => {
  assertArtifactReadActive(signal);
  assertArtifactFileRange(format, offset, length, Math.min(end, source.size));
  const bytes = await readByteSourceSlice(source, offset, length);
  assertArtifactReadActive(signal);
  if (bytes.length !== length)
    throw new ArtifactReaderFailure(
      "integrity",
      "Artifact source ended before its admitted extent",
      { integrityCheck: "read-coverage" },
    );
  return bytes;
};
