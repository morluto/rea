import { constants, inflateSync, zstdDecompressSync } from "node:zlib";

import { BinaryFormatFailure } from "../binaryContainer.js";
import { decodeLz4BlockWithin } from "../compression/lz4Block.js";
import { ZSTANDARD_WINDOW_LOG_MAX } from "../compression/zstandardExactFrame.js";

export const SQUASHFS_ZSTD_WINDOW_MAX_BYTES = 2 ** ZSTANDARD_WINDOW_LOG_MAX;

const ZSTD_DECODE_PARAMS = {
  [constants.ZSTD_d_windowLogMax]: ZSTANDARD_WINDOW_LOG_MAX,
} as const;

export class SquashfsCompressionError extends Error {
  readonly reason: "malformed" | "window";

  constructor(
    reason: "malformed" | "window",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SquashfsCompressionError";
    this.reason = reason;
  }
}

export type SquashfsStoredCompressor = "gzip" | "lz4" | "zstd";

export const decompressSquashfsBlock = async (
  compressor: SquashfsStoredCompressor,
  stored: Buffer,
  maxOutputLength: number,
  assertActive?: () => void,
): Promise<Buffer> => {
  if (compressor === "lz4") {
    try {
      return await decodeLz4BlockWithin(stored, maxOutputLength, assertActive);
    } catch (cause) {
      if (!(cause instanceof BinaryFormatFailure)) throw cause;
      throw new SquashfsCompressionError(
        "malformed",
        `SquashFS LZ4 block is not readable: ${cause.message}`,
        { cause },
      );
    }
  }
  try {
    return compressor === "gzip"
      ? inflateSync(stored, { maxOutputLength })
      : zstdDecompressSync(stored, {
          maxOutputLength,
          params: ZSTD_DECODE_PARAMS,
        });
  } catch (cause) {
    const code =
      cause !== null && typeof cause === "object" && "code" in cause
        ? String(cause.code)
        : undefined;
    if (code === "ZSTD_error_frameParameter_windowTooLarge")
      throw new SquashfsCompressionError(
        "window",
        `SquashFS Zstandard block requests a decoder window above ${String(SQUASHFS_ZSTD_WINDOW_MAX_BYTES)} bytes`,
        { cause },
      );
    throw new SquashfsCompressionError(
      "malformed",
      "SquashFS compressed block is not readable",
      { cause },
    );
  }
};
