import type { FileHandle } from "node:fs/promises";

export interface PositionedReader {
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ readonly bytesRead: number }>;
}

const assertReadRange = (
  position: number,
  length: number,
  destination?: Buffer,
): void => {
  if (
    !Number.isSafeInteger(position) ||
    position < 0 ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    !Number.isSafeInteger(position + length) ||
    (destination !== undefined && destination.length !== length)
  )
    throw new RangeError("Invalid file read range");
};

export const MAX_FILE_HANDLE_READ_CHUNK_BYTES = 16 * 1024 * 1024;

export const readFileHandleRange = async (
  handle: PositionedReader,
  position: number,
  length: number,
  assertActive: (bytesRead: number) => void = () => {},
  destination?: Buffer,
): Promise<Buffer> => {
  assertReadRange(position, length, destination);
  assertActive(0);
  const bytes = destination ?? Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    assertActive(filled);
    const chunkLength = Math.min(
      length - filled,
      MAX_FILE_HANDLE_READ_CHUNK_BYTES,
    );
    const { bytesRead } =
      filled < 0x8000_0000
        ? await handle.read(bytes, filled, chunkLength, position + filled)
        : await handle.read(
            bytes.subarray(filled, filled + chunkLength),
            0,
            chunkLength,
            position + filled,
          );
    if (bytesRead === 0) break;
    filled += bytesRead;
    assertActive(filled);
  }
  return bytes.subarray(0, filled);
};

export const createCachedPrefixReader =
  (
    handle: Pick<FileHandle, "read">,
    prefix: Buffer,
    fileSize: number,
    assertActive: (bytesRead: number) => void = () => {},
  ): ((position: number, length: number) => Promise<Buffer>) =>
  async (position, length) => {
    assertReadRange(position, length);
    assertActive(0);

    if (position + length <= prefix.length)
      return prefix.subarray(position, position + length);
    if (prefix.length >= fileSize)
      return prefix.subarray(
        Math.min(position, fileSize),
        Math.min(position + length, fileSize),
      );
    const bytes = await readFileHandleRange(
      handle,
      position,
      length,
      assertActive,
    );
    assertActive(bytes.length);
    return bytes;
  };
