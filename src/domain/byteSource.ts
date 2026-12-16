import { bufferView } from "./binaryContainer.js";

export interface ByteSource {
  readonly size: number;
  readonly prefix?: Buffer;
  readRange(offset: number, length: number): Promise<Buffer>;
}

export const readByteSourceSlice = (
  source: ByteSource,
  offset: number,
  length: number,
): Promise<Buffer> => {
  if (length <= 0 || offset >= source.size)
    return Promise.resolve(Buffer.alloc(0));
  const clamped = Math.min(length, source.size - offset);
  if (source.prefix !== undefined && offset + clamped <= source.prefix.length)
    return Promise.resolve(source.prefix.subarray(offset, offset + clamped));
  return source.readRange(offset, clamped);
};

export interface PrefixedByteSource extends ByteSource {
  readonly prefix: Buffer;
}

export const bufferByteSource = (
  data: Uint8Array,
  prefixBytes = data.length,
): PrefixedByteSource => {
  const bytes = bufferView(data);
  return {
    size: bytes.length,
    prefix: bytes.subarray(0, prefixBytes),
    readRange: (offset, length) =>
      Promise.resolve(
        offset < 0 || length <= 0 || offset >= bytes.length
          ? Buffer.alloc(0)
          : bytes.subarray(offset, Math.min(bytes.length, offset + length)),
      ),
  };
};
