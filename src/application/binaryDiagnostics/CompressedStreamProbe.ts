import type { Transform } from "node:stream";
import {
  constants,
  crc32,
  createInflate,
  createInflateRaw,
  createZstdDecompress,
} from "node:zlib";

import { BinaryReader, readUint32At } from "../../domain/binaryContainer.js";
import {
  readByteSourceSlice,
  type ByteSource,
} from "../../domain/byteSource.js";
import {
  gzipHeaderEnd,
  GZIP_TRAILER_BYTES,
} from "../../domain/compression/gzipMember.js";
import { ZSTANDARD_WINDOW_LOG_MAX } from "../../domain/compression/zstandardExactFrame.js";
import {
  ZSTANDARD_MAGIC_BYTES,
  zstandardFrameMagicStatus,
  zstandardFrameReads,
} from "../../domain/compression/zstandardFrameWire.js";
import { hasGzipMagic } from "../../domain/tarFormat.js";
import { systemCodeFromError } from "../../kernel/reportedSystemCode.js";
import {
  assertArtifactReadActive,
  assertArtifactReadLength,
} from "../../resources/index.js";

export type CompressedStreamFormat = "zlib" | "gzip" | "zstd";

export interface CompressedStreamBudget {
  encodedBytes: number;
  decodedBytes: number;
}

type Failure =
  | "invalid"
  | "truncated"
  | "needs_dictionary"
  | "window_too_large"
  | "header_limit"
  | "encoded_budget"
  | "decoded_budget";

type Extent =
  | {
      readonly outcome: "complete";
      readonly encodedLength: number;
      readonly decodedLength: number;
    }
  | { readonly outcome: Failure };

export type CompressedStreamProbe = {
  readonly format: CompressedStreamFormat;
} & Extent;

const FIRST_CHUNK_BYTES = 512;
const MAX_CHUNK_BYTES = 64 * 1024;
const MIN_OUTPUT_CHUNK_BYTES = 64;
const MAX_OUTPUT_CHUNK_BYTES = 16 * 1024;
const ZSTD_WALK_WINDOW_BYTES = 4 * 1024;
export const MAX_GZIP_HEADER_BYTES = 1024 * 1024;

const decoderFailure = (cause: unknown): Failure => {
  const code = systemCodeFromError(cause);
  if (code === "Z_BUF_ERROR") return "truncated";
  if (code === "Z_NEED_DICT" || code === "ZSTD_error_dictionary_wrong")
    return "needs_dictionary";
  if (code === "ZSTD_error_frameParameter_windowTooLarge")
    return "window_too_large";
  if (
    code === "Z_DATA_ERROR" ||
    (code?.startsWith("ZSTD_error_") === true &&
      code !== "ZSTD_error_memory_allocation")
  )
    return "invalid";
  throw cause;
};

interface ProbeInput {
  readonly source: ByteSource;
  readonly budget: CompressedStreamBudget;
  readonly signal: AbortSignal | undefined;
}

const take = async (
  { source, budget, signal }: ProbeInput,
  position: number,
  length: number,
): Promise<Buffer> => {
  const allowed = Math.min(length, source.size - position, budget.encodedBytes);
  if (allowed <= 0) return Buffer.alloc(0);
  assertArtifactReadActive(signal);
  const bytes = await readByteSourceSlice(source, position, allowed);
  assertArtifactReadActive(signal);
  assertArtifactReadLength(
    "compressed stream",
    position,
    allowed,
    bytes.length,
  );
  budget.encodedBytes -= bytes.length;
  return bytes;
};

const shortAt = (source: ByteSource, position: number): Failure =>
  position >= source.size ? "truncated" : "encoded_budget";

const decode = async (
  input: ProbeInput,
  createDecoder: (options: {
    readonly chunkSize: number;
  }) => Transform & { readonly bytesWritten: number },
  { start, end }: { readonly start: number; readonly end: number },
  onOutput?: (chunk: Buffer) => void,
): Promise<Extent> => {
  const { budget } = input;
  const chunkSize = Math.min(
    MAX_OUTPUT_CHUNK_BYTES,
    Math.max(MIN_OUTPUT_CHUNK_BYTES, budget.decodedBytes),
  );
  const decoder = createDecoder({ chunkSize });
  let decodedLength = 0;
  const settled = new Promise<Extent>((resolve, reject) => {
    decoder.on("data", (chunk: Buffer) => {
      decodedLength += chunk.length;
      budget.decodedBytes -= chunk.length;
      if (budget.decodedBytes < 0) {
        budget.decodedBytes = 0;
        resolve({ outcome: "decoded_budget" });
      } else onOutput?.(chunk);
    });
    decoder.once("end", () =>
      resolve({
        outcome: "complete",
        encodedLength: decoder.bytesWritten,
        decodedLength,
      }),
    );
    decoder.on("error", (cause) => {
      budget.decodedBytes = Math.max(0, budget.decodedBytes - chunkSize);
      try {
        resolve({ outcome: decoderFailure(cause) });
      } catch (unexpected: unknown) {
        reject(unexpected);
      }
    });
  });
  void settled.catch(() => undefined);
  try {
    let position = start;
    let size = FIRST_CHUNK_BYTES;
    for (;;) {
      const chunk = await take(input, position, Math.min(size, end - position));
      if (chunk.length === 0) {
        decoder.end();
        const result = await settled;
        return result.outcome === "truncated" && position < end
          ? { outcome: "encoded_budget" }
          : result;
      }
      position += chunk.length;
      const written = new Promise<undefined>((resolve) => {
        decoder.write(chunk, () => resolve(undefined));
      });
      const early = await Promise.race([settled, written]);
      if (early !== undefined) return early;
      if (decoder.bytesWritten < position - start) return await settled;
      size = Math.min(size * 2, MAX_CHUNK_BYTES);
    }
  } finally {
    decoder.destroy();
  }
};

const probeGzip = async (
  input: ProbeInput,
  offset: number,
): Promise<Extent> => {
  const { source } = input;
  let header = Buffer.alloc(0);
  for (let want = FIRST_CHUNK_BYTES; ; want *= 2) {
    const position = offset + header.length;
    const more = await take(
      input,
      position,
      Math.min(want, MAX_GZIP_HEADER_BYTES - header.length),
    );
    if (more.length === 0)
      return header.length === MAX_GZIP_HEADER_BYTES && position < source.size
        ? { outcome: "header_limit" }
        : { outcome: shortAt(source, position) };
    header = Buffer.concat([header, more]);
    if (header.length >= 3 && !hasGzipMagic(header))
      return { outcome: "invalid" };
    const body = gzipHeaderEnd(new BinaryReader(header, true, "gzip"), 0);
    if (body === "invalid") return { outcome: "invalid" };
    if (body === null) continue;
    let crc = 0;
    const member = await decode(
      input,
      createInflateRaw,
      { start: offset + body, end: source.size },
      (chunk) => {
        crc = crc32(chunk, crc);
      },
    );
    if (member.outcome !== "complete") return member;
    const trailerStart = offset + body + member.encodedLength;
    const trailer = await take(input, trailerStart, GZIP_TRAILER_BYTES);
    if (trailer.length < GZIP_TRAILER_BYTES)
      return { outcome: shortAt(source, trailerStart + trailer.length) };
    return readUint32At(trailer, 0, true) === crc &&
      readUint32At(trailer, 4, true) === member.decodedLength % 0x1_0000_0000
      ? {
          ...member,
          encodedLength: body + member.encodedLength + GZIP_TRAILER_BYTES,
        }
      : { outcome: "invalid" };
  }
};

const probeZstd = async (
  input: ProbeInput,
  offset: number,
): Promise<Extent> => {
  const { source } = input;
  const magic = await take(input, offset, ZSTANDARD_MAGIC_BYTES);
  const status = zstandardFrameMagicStatus(magic, 0);
  if (status === "incomplete")
    return { outcome: shortAt(source, offset + magic.length) };
  if (status !== "zstd") return { outcome: "invalid" };

  const reads = zstandardFrameReads(status, offset);
  let window: Buffer = Buffer.alloc(0);
  let windowStart = offset;
  let cursor = offset + ZSTANDARD_MAGIC_BYTES;
  let step = reads.next();
  while (!step.done) {
    const { length, inspect } = step.value;
    let field: Buffer = Buffer.alloc(0);
    if (inspect) {
      if (cursor + length > source.size) {
        cursor = source.size;
        break;
      }
      if (cursor + length > windowStart + window.length) {
        window = await take(input, cursor, ZSTD_WALK_WINDOW_BYTES);
        windowStart = cursor;
        if (window.length < length) return { outcome: "encoded_budget" };
      }
      field = window.subarray(
        cursor - windowStart,
        cursor - windowStart + length,
      );
    }
    cursor += length;
    step = reads.next(field);
  }
  if (step.done && step.value !== undefined) return { outcome: "invalid" };

  return decode(
    input,
    (options) =>
      createZstdDecompress({
        ...options,
        params: {
          [constants.ZSTD_d_windowLogMax]: ZSTANDARD_WINDOW_LOG_MAX,
        },
      }),
    { start: offset, end: Math.min(cursor, source.size) },
  );
};

export const probeCompressedStream = async (
  source: ByteSource,
  candidate: {
    readonly format: CompressedStreamFormat;
    readonly offset: number;
  },
  budget: CompressedStreamBudget,
  signal?: AbortSignal,
): Promise<CompressedStreamProbe> => {
  const { format, offset } = candidate;
  const input: ProbeInput = { source, budget, signal };
  assertArtifactReadActive(signal);
  const extent: Extent =
    offset >= source.size
      ? { outcome: "truncated" }
      : format === "gzip"
        ? await probeGzip(input, offset)
        : format === "zstd"
          ? await probeZstd(input, offset)
          : await decode(input, createInflate, {
              start: offset,
              end: source.size,
            });
  assertArtifactReadActive(signal);
  return { format, ...extent };
};
