import type { ArtifactReaderLimitParameter } from "../artifactReaderLimits.js";
import type { ArtifactLimitBoundary } from "../artifactOperationError.js";
import { err, ok, type Result } from "../result.js";

export interface RegionDecodeFailure {
  readonly kind: "malformed" | "truncated" | "limit" | "unsupported";
  readonly message: string;
  readonly offset?: number;
  readonly extent?: {
    readonly availableBytes: number;
    readonly requiredBytes: number;
  };
  readonly boundary?: ArtifactLimitBoundary;
  readonly readerLimit?: {
    readonly parameter: ArtifactReaderLimitParameter;
    readonly effective: number;
    readonly required?: number;
    readonly unit: "bytes" | "count";
  };
  readonly ceiling?: string;
}

export interface RegionDecoder<Image> {
  write(chunk: Uint8Array): Result<void, RegionDecodeFailure>;
  finish(): Result<Image, RegionDecodeFailure>;
}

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
