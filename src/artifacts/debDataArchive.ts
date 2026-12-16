import { constants, zstdDecompressSync } from "node:zlib";

import { decodeXz, type XzDecodeFailure } from "../compression/xzDecoder.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { ZSTANDARD_WINDOW_LOG_MAX } from "../domain/compression/zstandardExactFrame.js";
import { debArchiveCompressionFromName } from "../domain/deb/debPackage.js";
import {
  gunzipWithConsumedBytes,
  isGzip,
} from "../domain/desktop/gzipDocument.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  ArtifactReaderFailure,
  artifactFixedLimitFailure,
  artifactReaderLimitFailure,
  assertArtifactReadActive,
  malformedArtifact,
  unsupportedArtifact,
  type ArtifactFixedLimit,
} from "../resources/index.js";

const XZ_MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ZSTD_WINDOW_MAX_BYTES = 2 ** ZSTANDARD_WINDOW_LOG_MAX;

const DEB_ZSTD_WINDOW_CEILING: ArtifactFixedLimit = {
  name: "The Debian Zstandard decoder window allowance",
  kind: "parser",
  limit: ZSTD_WINDOW_MAX_BYTES,
  unit: "bytes",
  narrowing: `Repack data.tar.zst with a window of at most ${String(ZSTD_WINDOW_MAX_BYTES / 2 ** 20)} MiB, or inspect with a tool that admits larger windows, then retry.`,
};

const debXzDictionaryCeiling = (maximum: number): ArtifactFixedLimit => ({
  name: "The Debian XZ LZMA2 dictionary allowance",
  kind: "parser",
  limit: maximum,
  unit: "bytes",
  narrowing: `Repack data.tar.xz with an LZMA2 dictionary of at most ${String(maximum / 2 ** 20)} MiB, or inspect with a tool that admits larger dictionaries, then retry.`,
});

const looksLike = (bytes: Uint8Array, magic: Uint8Array): boolean =>
  bytes.length >= magic.length &&
  magic.every((byte, index) => bytes[index] === byte);

export const debExpandedBytesLimitFailure = (
  maxBytes: number,
  requiredBytes?: number,
): ArtifactReaderFailure =>
  artifactReaderLimitFailure(
    "artifact_limits.expanded_bytes",
    maxBytes,
    "bytes",
    requiredBytes,
  );

const mapXzFailure = (
  name: string,
  failure: XzDecodeFailure,
  maxBytes: number,
): ArtifactReaderFailure => {
  if (failure.kind === "too_large")
    return debExpandedBytesLimitFailure(maxBytes);
  if (failure.kind === "dictionary_too_large")
    return artifactFixedLimitFailure(
      debXzDictionaryCeiling(failure.maximum),
      `${name} requires an XZ LZMA2 dictionary of ${String(failure.dictionaryBytes)} bytes, above the fixed ${String(failure.maximum / 2 ** 20)} MiB allowance; the stream is not necessarily corrupt.`,
      "memory",
    );
  if (failure.kind === "unavailable")
    return new ArtifactReaderFailure(
      "unavailable",
      `XZ decoder is unavailable to read ${name}.`,
    );
  return malformedArtifact(
    "deb",
    failure.kind === "truncated"
      ? `${name} has a truncated XZ stream.`
      : `${name} has a malformed XZ stream.`,
  );
};

const expandZstdData = (
  name: string,
  bytes: Uint8Array,
  maxBytes: number,
): Uint8Array => {
  try {
    const decoded = zstdDecompressSync(bytes, {
      maxOutputLength: Math.max(1, maxBytes),
      params: { [constants.ZSTD_d_windowLogMax]: ZSTANDARD_WINDOW_LOG_MAX },
    });
    if (decoded.length > maxBytes)
      throw debExpandedBytesLimitFailure(maxBytes, decoded.length);
    return decoded;
  } catch (cause: unknown) {
    if (cause instanceof ArtifactReaderFailure) throw cause;
    const code = (cause as { readonly code?: unknown }).code;
    if (code === "ERR_BUFFER_TOO_LARGE")
      throw debExpandedBytesLimitFailure(maxBytes);
    if (code === "ZSTD_error_frameParameter_windowTooLarge")
      throw artifactFixedLimitFailure(
        DEB_ZSTD_WINDOW_CEILING,
        `${name} requires a Zstandard decoder window above the fixed ${String(ZSTD_WINDOW_MAX_BYTES / 2 ** 20)} MiB allowance; the stream is not necessarily corrupt.`,
        "memory",
        { cause },
      );
    throw malformedArtifact("deb", errorMessage(cause), { cause });
  }
};

const expandXzData = async (
  name: string,
  bytes: Uint8Array,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> => {
  let out;
  try {
    out = await decodeXz(bytes, maxBytes, signal);
  } catch (cause: unknown) {
    assertArtifactReadActive(signal);
    if (cause instanceof AnalysisCancelledError)
      throw new ArtifactReaderFailure("cancelled", "Artifact read cancelled", {
        cause: cause.cause ?? cause,
      });
    throw cause;
  }
  if (!out.ok) throw mapXzFailure(name, out.error, maxBytes);
  return out.value;
};

interface ExpandedDebDataArchive {
  readonly bytes: Uint8Array;
  readonly gzipBytesConsumed?: number;
}

export const expandDebDataArchive = async (
  name: string,
  bytes: Uint8Array,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<ExpandedDebDataArchive> => {
  const fromName = debArchiveCompressionFromName(name);
  const compression =
    fromName !== "unknown" && fromName !== "none"
      ? fromName
      : isGzip(bytes)
        ? "gzip"
        : looksLike(bytes, ZSTD_MAGIC)
          ? "zstd"
          : looksLike(bytes, XZ_MAGIC)
            ? "xz"
            : fromName;

  if (compression === "none") {
    if (bytes.length > maxBytes)
      throw debExpandedBytesLimitFailure(maxBytes, bytes.length);
    return { bytes };
  }
  if (compression === "gzip") {
    const out = gunzipWithConsumedBytes(bytes, maxBytes);
    if (!out.ok) {
      if (out.error === "too_large")
        throw debExpandedBytesLimitFailure(maxBytes);
      throw malformedArtifact("deb", `${name} is not a readable gzip stream.`);
    }
    return {
      bytes: out.value.bytes,
      gzipBytesConsumed: out.value.consumedBytes,
    };
  }
  if (compression === "zstd")
    return { bytes: expandZstdData(name, bytes, maxBytes) };
  if (compression === "xz")
    return { bytes: await expandXzData(name, bytes, maxBytes, signal) };
  throw unsupportedArtifact(
    "deb",
    `Unsupported .deb data archive compression (${compression}) for ${name}.`,
  );
};
