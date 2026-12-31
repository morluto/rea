import { NonzeroByteCounts } from "../domain/nonzeroByteCounts.js";
import type { createExactArtifactRead } from "./ArtifactFileRange.js";

const CHUNK_BYTES = 64 * 1024;
let zeroChunk: Buffer | undefined;

export class PaddingByteCounts extends NonzeroByteCounts {
  uncheckedBytes = 0;
  firstUnchecked: number | undefined;
}

interface PaddingRange {
  readonly offset: number;
  readonly length: number;
  readonly counts: PaddingByteCounts;
}

export const scanArtifactPadding = async (input: {
  readonly ranges: readonly PaddingRange[];
  readonly budget: number;
  readonly read: ReturnType<typeof createExactArtifactRead>;
}): Promise<void> => {
  let remaining = input.budget;
  let buffer: Buffer | undefined;
  for (const { offset, length, counts } of input.ranges) {
    const end = offset + length;
    let cursor = offset;
    while (cursor < end && remaining > 0) {
      const size = Math.min(end - cursor, remaining, CHUNK_BYTES);
      if (buffer === undefined || buffer.length < size)
        buffer = Buffer.alloc(size);
      const bytes = await input.read(
        cursor,
        size,
        buffer.length === size ? buffer : buffer.subarray(0, size),
      );
      zeroChunk ??= Buffer.alloc(CHUNK_BYTES);
      if (bytes.compare(zeroChunk, 0, bytes.length) !== 0)
        counts.observe(bytes, cursor);
      cursor += size;
      remaining -= size;
    }
    if (cursor < end) {
      counts.uncheckedBytes += end - cursor;
      counts.firstUnchecked ??= cursor;
    }
  }
};
