import type { PrefixedByteSource } from "../../domain/byteSource.js";

export const elfFixtureByteSource = (
  bytes: Buffer,
  prefixBytes = 4096,
  readRange: PrefixedByteSource["readRange"] = async (offset, length) =>
    bytes.subarray(offset, offset + length),
): PrefixedByteSource => ({
  size: bytes.length,
  prefix: bytes.subarray(0, prefixBytes),
  readRange,
});
