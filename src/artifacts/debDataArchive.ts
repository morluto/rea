import type { FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createZstdDecompress } from "node:zlib";

import {
  decodeXz,
  XzInputChangedError,
  type XzDecodeFailure,
} from "../compression/xzDecoder.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { Budget } from "../domain/budget.js";
import { ZSTANDARD_WINDOW_LOG_MAX } from "../domain/compression/zstandardExactFrame.js";
import {
  ZstandardFramingError,
  zstandardFrameChunks,
} from "../domain/compression/zstandardFrameChunks.js";
import { debArchiveCompressionFromName } from "../domain/deb/debPackage.js";
import { isGzip } from "../domain/desktop/gzipDocument.js";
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
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  GzipTarStream,
  TarStreamEnded,
  type TrailingCarrierBytes,
} from "./tar/TarByteStream.js";

const DECODE_CHUNK_BYTES = 64 * 1024;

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

const expandZstdData = async (
  member: DebDataMemberRange,
  handle: FileHandle,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> => {
  assertArtifactReadActive(signal);
  const budget = new Budget(maxBytes);
  const end = member.start + member.size;
  const read = createExactArtifactRead("deb", handle, end, signal);
  const input = Readable.from(
    (async function* () {
      for (
        let offset = member.start;
        offset < end;
        offset += DECODE_CHUNK_BYTES
      )
        yield await read(offset, Math.min(DECODE_CHUNK_BYTES, end - offset));
    })(),
    { objectMode: false },
  );
  try {
    return await pipeline(
      input,
      zstandardFrameChunks,
      createZstdDecompress({
        params: { [constants.ZSTD_d_windowLogMax]: ZSTANDARD_WINDOW_LOG_MAX },
      }),
      async (output) => {
        const chunks: Buffer[] = [];
        for await (const value of output) {
          assertArtifactReadActive(signal);
          const chunk = value as Buffer;
          budget.charge(chunk.length, () =>
            debExpandedBytesLimitFailure(maxBytes),
          );
          chunks.push(chunk);
        }
        assertArtifactReadActive(signal);
        return Buffer.concat(chunks, budget.used);
      },
      signal === undefined ? {} : { signal },
    );
  } catch (cause: unknown) {
    assertArtifactReadActive(signal);
    if (cause instanceof ArtifactReaderFailure) throw cause;
    const code =
      cause instanceof Error && "code" in cause
        ? String(cause.code)
        : undefined;
    if (code === "ZSTD_error_frameParameter_windowTooLarge")
      throw artifactFixedLimitFailure(
        DEB_ZSTD_WINDOW_CEILING,
        `${member.name} requires a Zstandard decoder window above the fixed ${String(ZSTD_WINDOW_MAX_BYTES / 2 ** 20)} MiB allowance; the stream is not necessarily corrupt.`,
        "memory",
        { cause },
      );
    if (
      cause instanceof ZstandardFramingError ||
      code?.includes("ZSTD") === true
    )
      throw malformedArtifact("deb", errorMessage(cause), { cause });
    throw cause;
  }
};

const expandXzData = async (
  member: DebDataMemberRange,
  handle: FileHandle,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> => {
  const read = createExactArtifactRead(
    "deb",
    handle,
    member.start + member.size,
    signal,
  );
  let out;
  try {
    out = await decodeXz(
      {
        length: member.size,
        read: (offset, length) => read(member.start + offset, length),
      },
      maxBytes,
      signal,
    );
  } catch (cause: unknown) {
    assertArtifactReadActive(signal);
    if (cause instanceof XzInputChangedError)
      throw new ArtifactReaderFailure(
        "integrity",
        `${member.name} changed after XZ preflight.`,
        { cause, integrityCheck: "read-coverage" },
      );
    if (cause instanceof AnalysisCancelledError)
      throw new ArtifactReaderFailure("cancelled", "Artifact read cancelled", {
        cause: cause.cause ?? cause,
      });
    throw cause;
  }
  if (!out.ok) throw mapXzFailure(member.name, out.error, maxBytes);
  return out.value;
};

interface ExpandedDebDataArchive {
  readonly bytes: Uint8Array;
  readonly gzipTail?: TrailingCarrierBytes;
}

export const debDataCompression = (name: string, bytes: Uint8Array) => {
  const fromName = debArchiveCompressionFromName(name);
  return fromName !== "unknown" && fromName !== "none"
    ? fromName
    : isGzip(bytes)
      ? "gzip"
      : looksLike(bytes, ZSTD_MAGIC)
        ? "zstd"
        : looksLike(bytes, XZ_MAGIC)
          ? "xz"
          : fromName;
};

const expandGzipData = async (
  member: DebDataMemberRange,
  handle: FileHandle,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<ExpandedDebDataArchive> => {
  const budget = new Budget(maxBytes);
  const stream = new GzipTarStream(
    handle,
    member.size,
    (bytes) =>
      budget.charge(bytes, () => debExpandedBytesLimitFailure(maxBytes)),
    member.start,
  );
  try {
    const chunks: Buffer[] = [];
    for (;;) {
      const chunk = await stream.read(DECODE_CHUNK_BYTES, signal);
      if (chunk.length === 0) break;
      chunks.push(chunk);
    }
    const gzipTail = await stream.trailingCarrierNonZero(signal);
    assertArtifactReadActive(signal);
    return { bytes: Buffer.concat(chunks, budget.used), gzipTail };
  } catch (cause: unknown) {
    if (!(cause instanceof TarStreamEnded)) throw cause;
    throw malformedArtifact(
      "deb",
      `${member.name} is not a readable gzip stream.`,
      { cause },
    );
  } finally {
    stream.close();
  }
};

export interface DebDataMemberRange {
  readonly name: string;
  readonly start: number;
  readonly size: number;
}

export const expandDebDataArchive = async (
  member: DebDataMemberRange,
  compression: Exclude<ReturnType<typeof debDataCompression>, "none">,
  handle: FileHandle,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<ExpandedDebDataArchive> => {
  if (compression === "gzip")
    return expandGzipData(member, handle, maxBytes, signal);
  if (compression === "zstd")
    return { bytes: await expandZstdData(member, handle, maxBytes, signal) };
  if (compression === "xz")
    return { bytes: await expandXzData(member, handle, maxBytes, signal) };
  throw unsupportedArtifact(
    "deb",
    `Unsupported .deb data archive compression (${compression}) for ${member.name}.`,
  );
};
