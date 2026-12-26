import type { Transform } from "node:stream";
import * as zlib from "node:zlib";

import { Budget } from "../../domain/budget.js";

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
  chargeArtifactExpansion,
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
  decoded: number | { readonly lowerBound: number },
) =>
  malformedInput(
    MACOS_PKG_FORMAT,
    typeof decoded === "number"
      ? `${path} extracted size ${String(declaredSize)} does not match the ${String(decoded)}-byte decoded member`
      : `${path} declares ${String(declaredSize)} extracted bytes but decoding produced at least ${String(decoded.lowerBound)} bytes`,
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
  archivedBytes: number,
): Transform => {
  const inflate = zlib.createInflate();
  const budget = new Budget(maxOutputBytes);
  const push = inflate.push.bind(inflate);
  inflate.push = ((chunk: unknown, encoding?: BufferEncoding) => {
    if (chunk === null && inflate.bytesWritten < archivedBytes) {
      inflate.destroy(
        malformedArtifact(
          MACOS_PKG_FORMAT,
          inflateTrailingBytesMessage(
            path,
            archivedBytes - inflate.bytesWritten,
            true,
          ),
          { field: "gzip" },
        ),
      );
      return false;
    }
    if (chunk !== null && chunk !== undefined) {
      const refusal = chargeArtifactExpansion(
        budget,
        (chunk as Buffer).length,
        "memory",
        "lower-bound",
      );
      if (refusal !== undefined) {
        inflate.destroy(refusal);
        return false;
      }
    }
    return push(chunk, encoding);
  }) as typeof inflate.push;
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
