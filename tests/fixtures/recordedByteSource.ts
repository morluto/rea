import type { PrefixedByteSource } from "../../src/domain/byteSource.js";

export const recordedByteSource = (
  bytes: Buffer,
  prefix: Buffer,
  reads: { offset: number; length: number }[],
): PrefixedByteSource => ({
  size: bytes.length,
  prefix,
  readRange: async (offset, length) => {
    reads.push({ offset, length });
    return bytes.subarray(offset, offset + length);
  },
});
