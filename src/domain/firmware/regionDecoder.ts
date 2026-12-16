import type { ArtifactReaderLimitParameter } from "../artifactReaderLimits.js";
import type { ArtifactLimitBoundary } from "../artifactOperationError.js";
import { err, ok, type Result } from "../result.js";

/** A whole-file refusal from a firmware decoder; no partial regions accompany it. */
export interface RegionDecodeFailure {
  /**
   * `truncated` means the bytes end before a structure the format declares;
   * `malformed` means they break the format's rules.
   */
  readonly kind: "malformed" | "truncated" | "limit" | "unsupported";
  readonly message: string;
  /** For `truncated`: the bytes present and the bytes the structure needs. */
  readonly extent?: {
    readonly availableBytes: number;
    readonly requiredBytes: number;
  };
  readonly boundary?: ArtifactLimitBoundary;
  /**
   * Exact per-call admission at the decoder boundary, and its requirement
   * when the input declares it.
   */
  readonly readerLimit?: {
    readonly parameter: ArtifactReaderLimitParameter;
    readonly effective: number;
    readonly required?: number;
    readonly unit: "bytes" | "count";
  };
  /**
   * Format-specific ceiling id. The owning reader maps it to a registered
   * fixed allowance. Absent, a limit refusal stays a generic fixed-limit failure.
   */
  readonly ceiling?: string;
}

/** A streaming firmware decoder, fed the admitted file bytes in order. */
export interface RegionDecoder<Image> {
  write(chunk: Uint8Array): Result<void, RegionDecodeFailure>;
  finish(): Result<Image, RegionDecodeFailure>;
}

/** Refuse the stated file size before constructing the format's decoder. */
export const regionFileSizeLimit = (
  fileBytes: number,
  maximumBytes: number,
): Result<never, RegionDecodeFailure> | undefined =>
  Number.isSafeInteger(fileBytes) && fileBytes >= 0 && fileBytes <= maximumBytes
    ? undefined
    : err({
        kind: "limit",
        boundary: "file-size",
        message: `file is ${String(fileBytes)} bytes, exceeding the fixed ${String(maximumBytes)}-byte (${String(maximumBytes / (1024 * 1024))} MiB) ceiling`,
      });

/** Retain up to the admitted file size and decode the bytes received so far. */
export const createBufferedRegionDecoder = <Image>(
  fileBytes: number,
  decode: (bytes: Uint8Array) => Result<Image, RegionDecodeFailure>,
): RegionDecoder<Image> => {
  const bytes = new Uint8Array(fileBytes);
  let length = 0;
  return {
    write(chunk) {
      if (length + chunk.length > bytes.length)
        return err({
          kind: "limit",
          boundary: "file-size",
          message: "file grew beyond its admitted size while being read",
        });
      bytes.set(chunk, length);
      length += chunk.length;
      return ok(undefined);
    },
    finish: () => decode(bytes.subarray(0, length)),
  };
};
