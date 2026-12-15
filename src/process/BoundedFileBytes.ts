import type { FileHandle } from "node:fs/promises";

export interface BoundedFileReadOptions {
  readonly signal?: AbortSignal | undefined;
  readonly expectedSize?: number | undefined;
  readonly cancellationFailure?: ((reason: unknown) => Error) | undefined;
  readonly operationFailure?: ((cause: unknown) => Error) | undefined;
}

/** Read through EOF, returning undefined on overflow; leave the handle open. */
export const readBoundedFileBytes = async (
  handle: FileHandle,
  maxBytes: number,
  options: BoundedFileReadOptions = {},
): Promise<Buffer | undefined> => {
  const { signal, expectedSize, cancellationFailure, operationFailure } =
    options;
  const read = async (
    buffer: Buffer,
    offset: number,
    length: number,
  ): Promise<{ readonly bytesRead: number }> => {
    try {
      return await handle.read(buffer, offset, length, null);
    } catch (cause: unknown) {
      if (operationFailure !== undefined) throw operationFailure(cause);
      throw cause;
    }
  };
  const assertActive = (): void => {
    if (signal?.aborted && cancellationFailure !== undefined)
      throw cancellationFailure(signal.reason);
    signal?.throwIfAborted();
  };
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new RangeError("File byte limit must be a nonnegative safe integer");
  if (
    expectedSize !== undefined &&
    (!Number.isSafeInteger(expectedSize) ||
      expectedSize < 0 ||
      expectedSize > maxBytes)
  )
    throw new RangeError("Expected file size must fit the byte limit");
  assertActive();
  const readChunks = async (
    chunks: Buffer[],
    initialTotal: number,
  ): Promise<Buffer | undefined> => {
    const buffer = Buffer.allocUnsafe(
      Math.min(64 * 1_024, maxBytes - initialTotal + 1),
    );
    let total = initialTotal;
    let filled = 0;
    for (;;) {
      assertActive();
      const { bytesRead } = await read(
        buffer,
        filled,
        Math.min(buffer.length - filled, maxBytes - total + 1),
      );
      assertActive();
      if (bytesRead === 0) {
        if (filled > 0) chunks.push(buffer.subarray(0, filled));
        return Buffer.concat(chunks, total);
      }
      total += bytesRead;
      if (total > maxBytes) return undefined;
      // Keep one entry per full buffer even when reads return a byte at a time.
      filled += bytesRead;
      if (filled === buffer.length) {
        chunks.push(Buffer.from(buffer));
        filled = 0;
      }
    }
  };
  if (expectedSize === undefined) return readChunks([], 0);
  // Allocate one extra probe byte so an unchanged file is read in a single
  // buffer without Buffer.concat while still proving EOF (or detecting growth).
  const buffer = Buffer.allocUnsafe(expectedSize + 1);
  let total = 0;
  for (;;) {
    assertActive();
    const { bytesRead } = await read(buffer, total, buffer.length - total);
    assertActive();
    if (bytesRead === 0) {
      const bytes = buffer.subarray(0, total);
      return buffer.buffer.byteLength > Math.max(Buffer.poolSize, 2 * total)
        ? Buffer.from(bytes)
        : bytes;
    }
    total += bytesRead;
    if (total > maxBytes) return undefined;
    if (total === buffer.length) return readChunks([buffer], total);
  }
};
