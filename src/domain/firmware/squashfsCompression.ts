import { constants, inflateSync, zstdDecompressSync } from "node:zlib";

import { BinaryFormatFailure } from "../binaryContainer.js";
import { decodeLz4BlockWithin } from "../compression/lz4Block.js";
import { ZSTANDARD_WINDOW_LOG_MAX } from "../compression/zstandardExactFrame.js";

/**
 * SquashFS gzip blocks are zlib wrappers (RFC 1950), not gzip members.
 * Zstandard uses the shared decoder window ceiling.
 */
export const SQUASHFS_ZSTD_WINDOW_MAX_BYTES = 2 ** ZSTANDARD_WINDOW_LOG_MAX;

const ZSTD_DECODE_PARAMS = {
  [constants.ZSTD_d_windowLogMax]: ZSTANDARD_WINDOW_LOG_MAX,
} as const;

/** A compressed block broke its format, or its Zstandard window is too large. */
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

/** Compressors this reader decodes. */
export type SquashfsStoredCompressor = "gzip" | "lz4" | "zstd";

/**
 * Decompress one block. `maxOutputLength` is the format's output bound
 * (8192 for metadata, the exact file share for regular data, and the image
 * block size for fragments). LZ4 uses the
 * shared block decoder, which calls `assertActive` before each sequence so a
 * caller can cancel; its failures other than malformed input propagate.
 */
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
