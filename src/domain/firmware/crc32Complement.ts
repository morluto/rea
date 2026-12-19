import { crc32 } from "node:zlib";

export const crc32Complement = (bytes: Uint8Array): number =>
  ~crc32(bytes) >>> 0;
