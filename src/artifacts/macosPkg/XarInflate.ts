import type { Transform } from "node:stream";
import * as zlib from "node:zlib";

import {
  MACOS_PKG_FORMAT,
  macosPkgLimitFailure,
  type MacosPkgParseError,
} from "../../domain/macosPkgFormat.js";
import { malformedInput, unsupportedInput } from "../../domain/parseFailure.js";
import { err, ok, type Result } from "../../domain/result.js";
import { errorMessage } from "../../kernel/errorMessage.js";
import { nodeCodecResult } from "../../kernel/nodeCodecResult.js";
import {
  ArtifactReaderFailure,
  artifactReaderLimitFailure,
  malformedArtifact,
} from "../../resources/index.js";

const STORED_ENCODINGS = new Set([
  "application/octet-stream",
  "",
  "application/x-macbinary",
]);

const ZLIB_ENCODINGS = new Set([
  "application/x-gzip",
  "application/gzip",
  "application/zlib",
]);

export const isXarStoredEncoding = (encoding: string): boolean =>
  STORED_ENCODINGS.has(encoding);

export const isXarZlibEncoding = (encoding: string): boolean =>
  ZLIB_ENCODINGS.has(encoding);

/**
 * Largest archived (heap) length a member may span for a decode allowance.
 * Stored members are copied as-is; a zlib stream that decodes within the
 * allowance never needs more than zlib's compressBound of it. Unsupported
 * encodings are never read, so they have no input allowance.
 */
export const maxXarArchivedBytes = (
  encoding: string,
  maxOutputBytes: number,
): number => {
  if (isXarStoredEncoding(encoding)) return maxOutputBytes;
  if (!isXarZlibEncoding(encoding)) return 0;
  return (
    maxOutputBytes +
    Math.floor(maxOutputBytes / 4096) +
    Math.floor(maxOutputBytes / 16384) +
    Math.floor(maxOutputBytes / 33554432) +
    13
  );
};

export const extractedSizeExceedsBudget = (
  declaredSize: number,
  maxOutputBytes: number,
): boolean => declaredSize > maxOutputBytes;

export const extractedSizeLimitError = (
  path: string,
  declaredSize: number,
  maxOutputBytes: number,
): MacosPkgParseError =>
  macosPkgLimitFailure(
    `${path} extracted size ${String(declaredSize)} exceeds the ${String(maxOutputBytes)}-byte decode allowance`,
    {
      name: "macos_pkg_extracted_size",
      maximum: maxOutputBytes,
      required: declaredSize,
    },
    "size",
  );

export const extractedSizeMismatchError = (
  path: string,
  declaredSize: number,
  actualLength: number,
): MacosPkgParseError =>
  malformedInput(
    MACOS_PKG_FORMAT,
    `${path} extracted size ${String(declaredSize)} does not match the ${String(actualLength)}-byte decoded member`,
    { field: "extracted-size" },
  );

export const isZlibOutputLimitError = (cause: unknown): boolean => {
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? cause.code
      : undefined;
  if (code === "ERR_BUFFER_TOO_LARGE") return true;
  const message = errorMessage(cause);
  return (
    /exceeding/iu.test(message) ||
    /maxOutputLength/u.test(message) ||
    /too small/iu.test(message)
  );
};

const inflateLimitError = (
  path: string,
  maxOutputBytes: number,
): MacosPkgParseError =>
  macosPkgLimitFailure(
    `${path} zlib payload exceeds the ${String(maxOutputBytes)}-byte decode allowance`,
    {
      name: "macos_pkg_extracted_size",
      maximum: maxOutputBytes,
    },
    "gzip",
  );

const inflateTrailingBytesMessage = (
  path: string,
  trailingBytes: number,
  lowerBound = false,
): string =>
  `${path} zlib payload has ${lowerBound ? "at least " : ""}${String(trailingBytes)} trailing byte(s) after the zlib stream`;

export const inflateXarMemberBytes = (
  archived: Buffer,
  encoding: string,
  maxOutputBytes: number,
  path: string,
): Result<Buffer, MacosPkgParseError> => {
  if (isXarStoredEncoding(encoding)) return ok(archived);
  if (!isXarZlibEncoding(encoding))
    return err(
      unsupportedInput(
        MACOS_PKG_FORMAT,
        `XAR member encoding ${encoding} is unsupported`,
        { field: "encoding", undecodedContent: true },
      ),
    );
  try {
    const { buffer, consumedBytes } = nodeCodecResult(
      zlib.inflateSync(archived, {
        info: true,
        maxOutputLength: maxOutputBytes,
      }),
    );
    if (consumedBytes !== archived.length)
      return err(
        malformedInput(
          MACOS_PKG_FORMAT,
          inflateTrailingBytesMessage(path, archived.length - consumedBytes),
          { field: "gzip" },
        ),
      );
    return ok(buffer);
  } catch (cause: unknown) {
    if (isZlibOutputLimitError(cause))
      return err(inflateLimitError(path, maxOutputBytes));
    return err(
      malformedInput(
        MACOS_PKG_FORMAT,
        `${path} zlib payload is not valid zlib data`,
        { field: "gzip", cause },
      ),
    );
  }
};

export const mapXarInflateStreamError = (
  cause: unknown,
  maxOutputBytes: number,
  path: string,
): ArtifactReaderFailure => {
  if (cause instanceof ArtifactReaderFailure) return cause;
  if (isZlibOutputLimitError(cause))
    return artifactReaderLimitFailure(
      "artifact_limits.expanded_bytes",
      maxOutputBytes,
      "bytes",
      undefined,
      "memory",
    );
  const detail =
    cause instanceof Error
      ? `XAR member zlib inflate failed: ${path}: ${cause.message}`
      : `XAR member zlib inflate failed: ${path}`;
  return malformedArtifact(MACOS_PKG_FORMAT, detail, {
    field: "gzip",
    cause,
  });
};

export const createBoundedXarInflate = (
  maxOutputBytes: number,
  path: string,
): Transform => {
  const inflate = zlib.createInflate();
  let emitted = 0;
  let inputBytes = 0;
  let streamEnded = false;
  let flushed = false;
  const checkTrailing = (): boolean => {
    if (inflate.destroyed) return true;
    if (inputBytes > inflate.bytesWritten) {
      inflate.destroy(
        malformedArtifact(
          MACOS_PKG_FORMAT,
          inflateTrailingBytesMessage(
            path,
            inputBytes - inflate.bytesWritten,
            true,
          ),
          { field: "gzip" },
        ),
      );
      return true;
    }
    return false;
  };
  const push = inflate.push.bind(inflate);
  inflate.push = ((chunk: unknown, encoding?: BufferEncoding) => {
    if (chunk === null) {
      streamEnded = true;
      if (!flushed) {
        if (checkTrailing()) return false;
        return true;
      }
      return push(null);
    }
    if (chunk !== undefined) {
      emitted += (chunk as Buffer).length;
      if (emitted > maxOutputBytes) {
        inflate.destroy(
          artifactReaderLimitFailure(
            "artifact_limits.expanded_bytes",
            maxOutputBytes,
            "bytes",
            emitted,
            "memory",
          ),
        );
        return false;
      }
    }
    return push(chunk, encoding);
  }) as typeof inflate.push;
  const transformStream = inflate as Transform & {
    _transform: (
      chunk: Buffer | string,
      encoding: BufferEncoding,
      callback: (error?: Error | null) => void,
    ) => void;
    _flush: (callback: (error?: Error | null) => void) => void;
  };
  const originalTransform = transformStream._transform.bind(inflate);
  transformStream._transform = (chunk, encoding, callback) => {
    inputBytes += chunk.length;
    if (streamEnded) {
      checkTrailing();
      callback();
      return;
    }
    originalTransform(chunk, encoding, (error) => {
      if (error !== undefined && error !== null) {
        callback(error);
        return;
      }
      if (streamEnded) checkTrailing();
      callback();
    });
  };
  const originalFlush = transformStream._flush.bind(inflate);
  transformStream._flush = (callback) => {
    flushed = true;
    if (checkTrailing()) {
      callback();
      return;
    }
    originalFlush((error) => {
      if (error !== undefined && error !== null) {
        callback(error);
        return;
      }
      if (checkTrailing()) {
        callback();
        return;
      }
      if (streamEnded) push(null);
      callback();
    });
  };
  const emit = inflate.emit.bind(inflate);
  inflate.emit = ((event: string | symbol, ...args: unknown[]) => {
    if (event === "error") {
      const mapped = mapXarInflateStreamError(args[0], maxOutputBytes, path);
      return emit(event, mapped);
    }
    return emit(event, ...args);
  }) as typeof inflate.emit;
  return inflate;
};
