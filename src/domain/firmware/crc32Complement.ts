import { crc32 } from "node:zlib";

/** CRC-32 without the final inversion, as the DFU and UBI headers store it. */
export const crc32Complement = (bytes: Uint8Array): number =>
  ~crc32(bytes) >>> 0;
