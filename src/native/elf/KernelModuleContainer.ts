import {
  ArtifactReaderFailure,
  malformedArtifact,
  truncatedArtifact,
  yieldArtifactRead,
} from "../../resources/index.js";
import {
  decodeZstandardFramesCooperative,
  ZSTANDARD_WINDOW_LOG_MAX,
} from "../../domain/compression/zstandardExactFrame.js";
import { ZstandardFrameAllowanceError } from "../../domain/compression/zstandardFrameAllowance.js";
import { ZSTANDARD_TRUNCATION_REASONS } from "../../domain/compression/zstandardFrameWire.js";
import { gunzip } from "../../domain/desktop/gzipDocument.js";
import { decodeXz } from "../../compression/XzDecoder.js";

/** Whole-file codecs `modinst` applies to a kernel module. */
export type KernelModuleCodec = "gzip" | "xz" | "zstd";

const OPERATION = "inspect_kernel_module";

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
      const decoded = await decodeXz(bytes, limit, signal, OPERATION);
      if (decoded.ok)
        return {
          status: "decoded",
          // A view over the decoder's output, never a second copy of it.
          bytes: Buffer.isBuffer(decoded.value)
            ? decoded.value
            : Buffer.from(
                decoded.value.buffer,
                decoded.value.byteOffset,
                decoded.value.byteLength,
              ),
        };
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
      // Walk every frame so a split image decodes whole and trailing bytes are
      // refused, whichever Node release runs.
      const decoded = await decodeZstandardFramesCooperative(
        bytes,
        {
          maxOutputLength: Math.max(1, limit),
          windowLogMax: ZSTANDARD_WINDOW_LOG_MAX,
        },
        () => yieldArtifactRead(signal),
      );
      if (decoded.ok) return { status: "decoded", bytes: decoded.bytes };
      if (decoded.reason === "output_limit") throw tooLarge(codec, limit);
      if (decoded.code === "ZSTD_error_frameParameter_windowTooLarge")
        return {
          status: "unsupported",
          limitation: `The zstd frame requires a decoder window above the ${String(2 ** ZSTANDARD_WINDOW_LOG_MAX)}-byte allowance. The stream is not necessarily corrupt, and it was not decoded.`,
        };
      // A frame-count refusal or a bad allowance setting is a resource or
      // configuration failure with its own recovery, not an unsupported file.
      if (
        decoded.reason === "invalid_allowance" &&
        decoded.configuration !== undefined
      )
        throw decoded.configuration;
      if (decoded.reason === "work_limit")
        throw new ZstandardFrameAllowanceError(
          {
            maxFrames: decoded.value ?? 0,
            source: decoded.source ?? "default",
          },
          decoded.offset,
        );
      if (
        (ZSTANDARD_TRUNCATION_REASONS as readonly string[]).includes(
          decoded.reason,
        )
      )
        throw truncatedArtifact(
          "zstd",
          "The container is a truncated zstd stream.",
        );
      throw malformedArtifact(
        "zstd",
        decoded.reason === "trailing_bytes"
          ? "The zstd container has bytes after its last frame."
          : "The container is not a readable zstd stream.",
      );
    }
  }
};
