import type { FileHandle } from "node:fs/promises";

/** Write a complete chunk at the descriptor's current position. */
export const writeFileHandleChunk = async (
  handle: FileHandle,
  chunk: Uint8Array,
  noProgress: () => Error,
  beforeWrite?: () => void,
): Promise<void> => {
  for (let offset = 0; offset < chunk.length;) {
    beforeWrite?.();
    const { bytesWritten } = await handle.write(
      chunk,
      offset,
      chunk.length - offset,
    );
    if (bytesWritten === 0) throw noProgress();
    offset += bytesWritten;
  }
};
