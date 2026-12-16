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

/**
 * Validate a physical extent before callers apply independent capacity
 * limits. A structure `format` declares past `end` is a truncated target;
 * a range REA computed that is not a byte range at all is a REA defect.
 */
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

/** Positional exact reads preserve short-read, cancellation and I/O semantics. */
export const readArtifactFileBytes = async (
  format: string,
  handle: Pick<FileHandle, "read">,
  position: number,
  length: number,
  end: number,
  signal?: AbortSignal,
): Promise<Buffer> => {
  assertArtifactFileRange(format, position, length, end);
  const buffer = Buffer.alloc(length);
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
    // The range was checked against the measured end, so a short read means
    // the file changed underneath the read.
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

/** Bind preparation reads to the carrier's measured extent. */
export const createExactArtifactRead =
  (
    format: string,
    handle: Pick<FileHandle, "read">,
    end: number,
    signal?: AbortSignal,
  ) =>
  (offset: number, length: number): Promise<Buffer> =>
    readArtifactFileBytes(format, handle, offset, length, end, signal);

/** Clip layout reads to the admitted extent, retaining exact-read integrity checks within it. */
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

/** Admit positional reads over a file with an optional already-read prefix. */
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

/** Read a declared range without losing short-read or cancellation evidence. */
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
