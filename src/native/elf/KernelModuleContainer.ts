import { constants, zstdDecompressSync } from "node:zlib";
import {
  ArtifactReaderFailure,
  malformedArtifact,
  truncatedArtifact,
} from "../../resources/index.js";
import { gunzip } from "../../domain/desktop/gzipDocument.js";
import { decodeXz } from "../../compression/XzDecoder.js";

/** Whole-file codecs `modinst` applies to a kernel module. */
export type KernelModuleCodec = "gzip" | "xz" | "zstd";

/** Largest Zstandard window the decoder accepts, as a power of two. */
const ZSTD_WINDOW_LOG_MAX = 27;

export type KernelModuleContainerDecode =
  | { readonly status: "decoded"; readonly bytes: Buffer }
  | { readonly status: "unsupported"; readonly limitation: string };

const tooLarge = (codec: KernelModuleCodec, limit: number) =>
  new ArtifactReaderFailure(
    "limit",
    `The decoded ${codec} kernel-module container exceeds the ${String(limit)}-byte expanded-size budget (max_file_bytes).`,
    { boundary: "file-size" },
  );

/**
 * Decode one whole-file gzip, xz, or zstd container within `limit` decoded
 * bytes. Nothing is executed, and the decoded ELF is never written to disk.
 * Exceeding the budget or reading a damaged stream throws; a stream the
 * decoders cannot take for a reason that is not the input's fault (missing
 * native xz binding, a dictionary or window above the decoder allowance) is
 * reported as unsupported so the container is never called absent or corrupt.
 */
export const decodeKernelModuleContainer = async (
  codec: KernelModuleCodec,
  bytes: Buffer,
  limit: number,
  signal?: AbortSignal,
): Promise<KernelModuleContainerDecode> => {
  switch (codec) {
    case "gzip": {
      const decoded = gunzip(bytes, limit);
      if (decoded.ok) return { status: "decoded", bytes: decoded.value };
      if (decoded.error === "too_large") throw tooLarge(codec, limit);
      throw malformedArtifact(
        "gzip",
        "The container is not a readable gzip stream.",
      );
    }
    case "xz": {
      const decoded = await decodeXz(bytes, limit, signal);
      if (decoded.ok)
        return { status: "decoded", bytes: Buffer.from(decoded.value) };
      switch (decoded.error.kind) {
        case "too_large":
          throw tooLarge(codec, limit);
        case "truncated":
          throw truncatedArtifact(
            "xz",
            "The container is a truncated xz stream.",
          );
        case "malformed":
          throw malformedArtifact(
            "xz",
            "The container is not a readable xz stream.",
            { cause: decoded.error.cause },
          );
        case "unavailable":
          return {
            status: "unsupported",
            limitation:
              "The xz decoder is unavailable on this platform, so the container was not decoded.",
          };
        case "dictionary_too_large":
          return {
            status: "unsupported",
            limitation: `The xz stream requires an LZMA2 dictionary of ${String(decoded.error.dictionaryBytes)} bytes, above the ${String(decoded.error.maximum)}-byte decoder allowance. The stream is not necessarily corrupt, and it was not decoded.`,
          };
      }
    }
    case "zstd": {
      try {
        return {
          status: "decoded",
          bytes: zstdDecompressSync(bytes, {
            maxOutputLength: Math.max(1, limit),
            params: { [constants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG_MAX },
          }),
        };
      } catch (cause: unknown) {
        const code = (cause as { readonly code?: unknown }).code;
        if (code === "ERR_BUFFER_TOO_LARGE") throw tooLarge(codec, limit);
        if (code === "ZSTD_error_frameParameter_windowTooLarge")
          return {
            status: "unsupported",
            limitation: `The zstd frame requires a decoder window above the ${String(2 ** ZSTD_WINDOW_LOG_MAX)}-byte allowance. The stream is not necessarily corrupt, and it was not decoded.`,
          };
        throw malformedArtifact(
          "zstd",
          "The container is not a readable zstd stream.",
          { cause },
        );
      }
    }
  }
};
