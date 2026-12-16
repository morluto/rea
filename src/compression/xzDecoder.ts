import { createHash } from "node:crypto";
import { throwIfCancelled } from "../domain/throwIfCancelled.js";
import { addAbortListener } from "node:events";
import { createRequire } from "node:module";
import { crc32 } from "node:zlib";

import {
  AnalysisCancelledError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { readUint32At } from "../domain/binaryContainer.js";
import { err, ok, type Result } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isAbortOf } from "../process/SignalAbort.js";

const OPERATION = "inspect_deb_package";
const XZ_MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
const XZ_HEADER_SIZE = 12;
const XZ_FOOTER_SIZE = 12;
const XZ_MIN_BLOCK_SIZE = 8;
const XZ_FILTER_LZMA2 = 0x21;
const XZ_STREAM_INPUT_CHUNK_BYTES = 64 * 1024;

export const XZ_DICTIONARY_MAX_BYTES = 128 * 1024 * 1024;

type XzApi = {
  readonly decompressStream: (
    input: ReadableStream<Uint8Array>,
  ) => ReadableStream<Buffer>;
  readonly compressSync: (input: string | Uint8Array) => Buffer;
};

export type XzBinding =
  | { readonly status: "ready"; readonly api: XzApi }
  | { readonly status: "unavailable"; readonly cause: unknown };

interface XzInputRange {
  readonly length: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export class XzInputChangedError extends Error {
  constructor() {
    super("XZ input changed after preflight read its bytes.");
    this.name = "XzInputChangedError";
  }
}

type XzScan<T> = Generator<
  { readonly offset: number; readonly length: number },
  T,
  Uint8Array
>;

export type XzDecodeFailure =
  | { readonly kind: "unavailable" }
  | { readonly kind: "truncated" }
  | { readonly kind: "malformed"; readonly cause?: unknown }
  | { readonly kind: "too_large" }
  | {
      readonly kind: "dictionary_too_large";
      readonly dictionaryBytes: number;
      readonly maximum: number;
    };

let loaded: XzBinding | undefined;
let override: XzBinding | undefined;

const loadNativeXz = (): XzBinding => {
  try {
    const require = createRequire(import.meta.url);
    const api = require("@napi-rs/lzma/xz") as XzApi;
    if (
      typeof api.decompressStream !== "function" ||
      typeof api.compressSync !== "function"
    )
      throw new Error(
        "@napi-rs/lzma/xz does not export streaming xz decompression and sync compression.",
      );
    return { status: "ready", api };
  } catch (cause: unknown) {
    return { status: "unavailable", cause };
  }
};

export const loadXzBinding = (): XzBinding => {
  if (override !== undefined) return override;
  loaded ??= loadNativeXz();
  return loaded;
};

export const replaceXzBindingForTests = (
  binding: XzBinding | undefined,
): void => {
  override = binding;
};

export const hasXzMagic = (bytes: Uint8Array, offset = 0): boolean => {
  if (offset < 0 || offset + XZ_MAGIC.length > bytes.length) return false;
  for (let i = 0; i < XZ_MAGIC.length; i++)
    if (bytes[offset + i] !== XZ_MAGIC[i]) return false;
  return true;
};

const readMbInt = (
  bytes: Uint8Array,
  offset: number,
  end: number = bytes.length,
): { readonly value: number; readonly next: number } | null => {
  let value = 0;
  for (let index = 0; index < 9; index++) {
    if (offset + index >= end) return null;
    const byte = bytes[offset + index]!;
    value += (byte & 0x7f) * 128 ** index;
    if (!Number.isSafeInteger(value)) return null;
    if ((byte & 0x80) === 0) return { value, next: offset + index + 1 };
  }
  return null;
};

export const lzma2DictionaryBytes = (props: number): number | null => {
  if (!Number.isInteger(props) || props < 0 || props > 40) return null;
  if (props === 40) return 0xffffffff;
  return (2 | (props & 1)) * 2 ** (Math.floor(props / 2) + 11);
};

const checkSizeForFlags = (flagsByte1: number): number | null => {
  if ((flagsByte1 & 0xf0) !== 0) return null;
  switch (flagsByte1 & 0x0f) {
    case 0x00:
      return 0;
    case 0x01:
      return 4;
    case 0x04:
      return 8;
    case 0x0a:
      return 32;
    default:
      return null;
  }
};

function* scanLzma2Block(
  start: number,
  end: number,
): XzScan<{
  readonly compressedSize: number;
  readonly uncompressedSize: number;
} | null> {
  let cursor = start;
  let uncompressedSize = 0;
  while (cursor < end) {
    const header = yield { offset: cursor, length: Math.min(6, end - cursor) };
    const control = header[0]!;
    if (control === 0x00)
      return {
        compressedSize: cursor + 1 - start,
        uncompressedSize,
      };
    if (control === 0x01 || control === 0x02) {
      if (cursor + 3 > end) return null;
      const chunkUncompressed = ((header[1]! << 8) | header[2]!) + 1;
      cursor += 3 + chunkUncompressed;
      if (cursor > end) return null;
      uncompressedSize += chunkUncompressed;
      if (!Number.isSafeInteger(uncompressedSize)) return null;
      continue;
    }
    if (control < 0x80) return null;
    const headerLength = control >= 0xc0 ? 6 : 5;
    if (cursor + headerLength > end) return null;
    const chunkUncompressed =
      (((control & 0x1f) << 16) | (header[1]! << 8) | header[2]!) + 1;
    const chunkCompressed = ((header[3]! << 8) | header[4]!) + 1;
    cursor += headerLength + chunkCompressed;
    if (cursor > end) return null;
    uncompressedSize += chunkUncompressed;
    if (!Number.isSafeInteger(uncompressedSize)) return null;
  }
  return null;
}

function* xzStreamEnd(from: number): XzScan<number> {
  let end = from;
  let window = 4;
  while (end >= 4) {
    const length = Math.min(window, end - (end % 4));
    const offset = end - length;
    const bytes = yield { offset, length };
    let cursor = length;
    while (
      cursor >= 4 &&
      bytes[cursor - 1] === 0 &&
      bytes[cursor - 2] === 0 &&
      bytes[cursor - 3] === 0 &&
      bytes[cursor - 4] === 0
    )
      cursor -= 4;
    if (cursor > 0) return offset + cursor;
    end = offset;
    window = window === 4 ? 64 : XZ_STREAM_INPUT_CHUNK_BYTES;
  }
  return end;
}

function* indexChecksum(start: number, end: number): XzScan<number> {
  let checksum = 0;
  for (
    let offset = start;
    offset < end;
    offset += XZ_STREAM_INPUT_CHUNK_BYTES
  ) {
    const bytes = yield {
      offset,
      length: Math.min(XZ_STREAM_INPUT_CHUNK_BYTES, end - offset),
    };
    checksum = crc32(bytes, checksum);
  }
  return checksum;
}

interface IndexRecord {
  readonly unpadded: number;
  readonly size: number;
  readonly next: number;
}

function* readIndexRecord(
  offset: number,
  end: number,
): XzScan<IndexRecord | null> {
  const bytes = yield { offset, length: Math.min(18, end - offset) };
  const unpadded = readMbInt(bytes, 0);
  if (unpadded === null || unpadded.value < XZ_MIN_BLOCK_SIZE) return null;
  const size = readMbInt(bytes, unpadded.next);
  return size === null
    ? null
    : { unpadded: unpadded.value, size: size.value, next: offset + size.next };
}

interface XzPreflight {
  readonly declaredUncompressed: number;
  readonly maxDictionaryBytes: number;
}

function* inspectXzStreams(
  length: number,
  maxUncompressed?: number,
): XzScan<Result<XzPreflight, XzDecodeFailure>> {
  if (length < XZ_HEADER_SIZE + XZ_FOOTER_SIZE)
    return err({ kind: "truncated" });
  const magic = yield { offset: 0, length: XZ_MAGIC.length };
  if (!hasXzMagic(magic)) return err({ kind: "malformed" });
  const lastStreamEnd = yield* xzStreamEnd(length);
  if (lastStreamEnd < XZ_HEADER_SIZE + XZ_FOOTER_SIZE)
    return err({ kind: "truncated" });
  let streamEnd = lastStreamEnd;

  let totalUncompressed = 0;
  let maxDictionaryBytes = 0;

  while (streamEnd > 0) {
    if (streamEnd < XZ_HEADER_SIZE + XZ_FOOTER_SIZE)
      return err({ kind: "malformed" });
    const footerStart = streamEnd - XZ_FOOTER_SIZE;
    const footer = yield { offset: footerStart, length: XZ_FOOTER_SIZE };
    if (footer[10] !== 0x59 || footer[11] !== 0x5a)
      return err({
        kind: streamEnd === lastStreamEnd ? "truncated" : "malformed",
      });
    if (readUint32At(footer, 0, true) !== crc32(footer.subarray(4, 10)))
      return err({ kind: "malformed" });
    const flags0 = footer[8]!;
    const flags1 = footer[9]!;
    const checkSize = checkSizeForFlags(flags1);
    if (flags0 !== 0x00 || checkSize === null)
      return err({ kind: "malformed" });

    const backwardSize = (readUint32At(footer, 4, true) + 1) * 4;
    const indexStart = footerStart - backwardSize;
    if (indexStart < XZ_HEADER_SIZE || backwardSize < 8)
      return err({ kind: "malformed" });

    const indexBodyEnd = footerStart - 4;
    const indexPrefix = yield {
      offset: indexStart,
      length: Math.min(10, indexBodyEnd - indexStart),
    };
    if (indexPrefix[0] !== 0x00) return err({ kind: "malformed" });
    const checksum = yield { offset: indexBodyEnd, length: 4 };
    if (
      readUint32At(checksum, 0, true) !==
      (yield* indexChecksum(indexStart, indexBodyEnd))
    )
      return err({ kind: "malformed" });

    const records = readMbInt(indexPrefix, 1);
    if (records === null) return err({ kind: "malformed" });

    const availableBlockBytes = indexStart - XZ_HEADER_SIZE;
    const maxPossibleBlocks = Math.min(
      Math.floor(availableBlockBytes / XZ_MIN_BLOCK_SIZE),
      Math.floor((indexBodyEnd - indexStart - records.next) / 2),
    );
    if (records.value > maxPossibleBlocks) return err({ kind: "malformed" });

    const recordsStart = indexStart + records.next;
    let cursor = recordsStart;
    let totalBlocksPadded = 0;

    for (let n = 0; n < records.value; n++) {
      const record = yield* readIndexRecord(cursor, indexBodyEnd);
      if (record === null) return err({ kind: "malformed" });
      const padded = Math.ceil(record.unpadded / 4) * 4;
      totalBlocksPadded += padded;
      if (
        !Number.isSafeInteger(totalBlocksPadded) ||
        totalBlocksPadded > availableBlockBytes
      )
        return err({ kind: "malformed" });
      totalUncompressed += record.size;
      if (!Number.isSafeInteger(totalUncompressed))
        return err({ kind: "malformed" });
      if (maxUncompressed !== undefined && totalUncompressed > maxUncompressed)
        return err({ kind: "too_large" });
      cursor = record.next;
    }

    const indexPadLength = indexBodyEnd - cursor;
    if (indexPadLength < 0 || indexPadLength > 3)
      return err({ kind: "malformed" });
    if (indexPadLength > 0) {
      const padding = yield { offset: cursor, length: indexPadLength };
      if (padding.some((byte) => byte !== 0)) return err({ kind: "malformed" });
    }

    const streamHeaderStart = indexStart - totalBlocksPadded - XZ_HEADER_SIZE;
    if (streamHeaderStart < 0) return err({ kind: "malformed" });
    const streamHeader = yield {
      offset: streamHeaderStart,
      length: XZ_HEADER_SIZE,
    };
    if (
      !hasXzMagic(streamHeader) ||
      streamHeader[6] !== flags0 ||
      streamHeader[7] !== flags1
    )
      return err({ kind: "malformed" });
    if (
      readUint32At(streamHeader, 8, true) !== crc32(streamHeader.subarray(6, 8))
    )
      return err({ kind: "malformed" });

    let blockOffset = streamHeaderStart + XZ_HEADER_SIZE;
    let recordCursor = recordsStart;
    let scannedUncompressed = 0;
    for (let n = 0; n < records.value; n++) {
      const record = yield* readIndexRecord(recordCursor, indexBodyEnd);
      if (record === null) return err({ kind: "malformed" });
      recordCursor = record.next;

      const [encodedHeaderSize] = yield { offset: blockOffset, length: 1 };
      if (encodedHeaderSize === undefined || encodedHeaderSize === 0)
        return err({ kind: "malformed" });
      const blockHeaderSize = (encodedHeaderSize + 1) * 4;
      if (blockOffset + blockHeaderSize + checkSize > indexStart)
        return err({ kind: "malformed" });
      const blockHeader = yield {
        offset: blockOffset,
        length: blockHeaderSize,
      };
      if (
        readUint32At(blockHeader, blockHeaderSize - 4, true) !==
        crc32(blockHeader.subarray(0, blockHeaderSize - 4))
      )
        return err({ kind: "malformed" });
      const blockFlags = blockHeader[1]!;
      if ((blockFlags & 0x3c) !== 0) return err({ kind: "malformed" });
      const numFilters = (blockFlags & 0x03) + 1;
      let headerCursor = 2;
      const headerBodyEnd = blockHeaderSize - 4;
      let headerCompressedSize: number | null = null;

      if ((blockFlags & 0x40) !== 0) {
        const compressedSize = readMbInt(
          blockHeader,
          headerCursor,
          headerBodyEnd,
        );
        if (compressedSize === null) return err({ kind: "malformed" });
        headerCompressedSize = compressedSize.value;
        headerCursor = compressedSize.next;
      }
      if ((blockFlags & 0x80) !== 0) {
        const uncompressedSize = readMbInt(
          blockHeader,
          headerCursor,
          headerBodyEnd,
        );
        if (uncompressedSize === null || uncompressedSize.value !== record.size)
          return err({ kind: "malformed" });
        headerCursor = uncompressedSize.next;
      }

      for (let f = 0; f < numFilters; f++) {
        const filterId = readMbInt(blockHeader, headerCursor, headerBodyEnd);
        if (filterId === null) return err({ kind: "malformed" });
        const propsSize = readMbInt(blockHeader, filterId.next, headerBodyEnd);
        if (propsSize === null) return err({ kind: "malformed" });
        headerCursor = propsSize.next;
        if (headerCursor + propsSize.value > headerBodyEnd)
          return err({ kind: "malformed" });
        const isLastFilter = f === numFilters - 1;
        if (filterId.value === XZ_FILTER_LZMA2) {
          if (!isLastFilter || propsSize.value !== 1)
            return err({ kind: "malformed" });
          const dictBytes = lzma2DictionaryBytes(blockHeader[headerCursor]!);
          if (dictBytes === null) return err({ kind: "malformed" });
          if (dictBytes > maxDictionaryBytes) maxDictionaryBytes = dictBytes;
          if (dictBytes > XZ_DICTIONARY_MAX_BYTES)
            return err({
              kind: "dictionary_too_large",
              dictionaryBytes: dictBytes,
              maximum: XZ_DICTIONARY_MAX_BYTES,
            });
        } else if (isLastFilter) {
          return err({ kind: "malformed" });
        }
        headerCursor += propsSize.value;
      }

      for (let i = headerCursor; i < headerBodyEnd; i++)
        if (blockHeader[i] !== 0) return err({ kind: "malformed" });

      const compressedStart = blockOffset + blockHeaderSize;
      const scanned = yield* scanLzma2Block(
        compressedStart,
        indexStart - checkSize,
      );
      if (scanned === null) return err({ kind: "malformed" });
      if (
        headerCompressedSize !== null &&
        scanned.compressedSize !== headerCompressedSize
      )
        return err({ kind: "malformed" });

      const padStart = compressedStart + scanned.compressedSize;
      const padLength = (4 - (scanned.compressedSize % 4)) % 4;
      const blockEnd = padStart + padLength + checkSize;
      if (blockEnd > indexStart) return err({ kind: "malformed" });
      if (padLength > 0) {
        const padding = yield { offset: padStart, length: padLength };
        if (padding.some((byte) => byte !== 0))
          return err({ kind: "malformed" });
      }

      const actualUnpadded =
        blockHeaderSize + scanned.compressedSize + checkSize;
      if (actualUnpadded !== record.unpadded) return err({ kind: "malformed" });

      scannedUncompressed += scanned.uncompressedSize;
      if (!Number.isSafeInteger(scannedUncompressed))
        return err({ kind: "malformed" });
      if (
        maxUncompressed !== undefined &&
        scannedUncompressed > maxUncompressed
      )
        return err({ kind: "too_large" });

      blockOffset = blockEnd;
    }

    if (blockOffset !== indexStart) return err({ kind: "malformed" });

    streamEnd = yield* xzStreamEnd(streamHeaderStart);
  }

  return ok({
    declaredUncompressed: totalUncompressed,
    maxDictionaryBytes,
  });
}

const inspectXzBytes = (
  bytes: Uint8Array,
  limit?: number,
): Result<XzPreflight, XzDecodeFailure> => {
  const scan = inspectXzStreams(bytes.length, limit);
  let step = scan.next();
  while (!step.done) {
    const { offset, length } = step.value;
    step = scan.next(bytes.subarray(offset, offset + length));
  }
  return step.value;
};

const digestXzPage = (bytes: Uint8Array): Buffer =>
  createHash("sha256").update(bytes).digest();

const inspectXzRange = async (
  input: XzInputRange,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<Result<XzInputRange, XzDecodeFailure>> => {
  // The native decoder must see the same metadata the preflight admitted.
  // Preflight does not check the opaque payload bytes in unvisited pages.
  const preflightDigests = new Map<number, Buffer>();
  const read = async (offset: number, length: number): Promise<Uint8Array> => {
    const bytes = await input.read(offset, length);
    const expected = preflightDigests.get(offset);
    if (expected !== undefined && !expected.equals(digestXzPage(bytes)))
      throw new XzInputChangedError();
    return bytes;
  };
  // The index and block-header walks interleave. Keep a few bounded pages
  // so either walk can reuse its current metadata page.
  const pages = new Map<number, Uint8Array>();
  const page = async (start: number) => {
    const bytes =
      pages.get(start) ??
      (await read(
        start,
        Math.min(XZ_STREAM_INPUT_CHUNK_BYTES, input.length - start),
      ));
    if (!preflightDigests.has(start))
      preflightDigests.set(start, digestXzPage(bytes));
    pages.delete(start);
    pages.set(start, bytes);
    if (pages.size > 4) pages.delete(pages.keys().next().value!);
    return bytes;
  };
  const scan = inspectXzStreams(input.length, limit);
  let step = scan.next();
  while (!step.done) {
    throwIfCancelled(OPERATION, signal);
    const { offset, length } = step.value;
    const start = offset - (offset % XZ_STREAM_INPUT_CHUNK_BYTES);
    const first = (await page(start)).subarray(
      offset - start,
      offset - start + length,
    );
    const bytes =
      first.length === length
        ? first
        : Buffer.concat(
            [
              first,
              (await page(start + XZ_STREAM_INPUT_CHUNK_BYTES)).subarray(
                0,
                length - first.length,
              ),
            ],
            length,
          );
    step = scan.next(bytes);
  }
  pages.clear();
  return step.value.ok ? ok({ length: input.length, read }) : step.value;
};

export const xzUncompressedSize = (bytes: Uint8Array): number | null => {
  const preflight = inspectXzBytes(bytes);
  return preflight.ok ? preflight.value.declaredUncompressed : null;
};

const isTruncatedXzError = (cause: unknown): boolean => {
  return /failed to fill whole buffer|unexpected eof/iu.test(
    errorMessage(cause),
  );
};

const chunkedReadableStream = (
  input: Uint8Array | XzInputRange,
  onReadFailure: (cause: unknown) => void,
): ReadableStream<Uint8Array> => {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset >= input.length) {
        controller.close();
        return;
      }
      const length = Math.min(
        XZ_STREAM_INPUT_CHUNK_BYTES,
        input.length - offset,
      );
      let bytes: Uint8Array;
      try {
        bytes =
          input instanceof Uint8Array
            ? input.subarray(offset, offset + length)
            : await input.read(offset, length);
      } catch (cause: unknown) {
        onReadFailure(cause);
        throw cause;
      }
      controller.enqueue(bytes);
      offset += length;
    },
  });
};

export const decodeXzInto = async (
  input: Uint8Array | XzInputRange,
  limit: number,
  write: (chunk: Uint8Array) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<Result<void, XzDecodeFailure>> => {
  throwIfCancelled(OPERATION, signal);
  const binding = loadXzBinding();
  if (binding.status === "unavailable") return err({ kind: "unavailable" });
  let checkedInput: Uint8Array | XzInputRange;
  if (input instanceof Uint8Array) {
    const preflight = inspectXzBytes(input, limit);
    if (!preflight.ok) return preflight;
    checkedInput = input;
  } else {
    const preflight = await inspectXzRange(input, limit, signal);
    throwIfCancelled(OPERATION, signal);
    if (!preflight.ok) return preflight;
    checkedInput = preflight.value;
  }

  let externalFailure: { readonly cause: unknown } | undefined;
  const recordFailure = (cause: unknown): void => {
    externalFailure ??= { cause };
  };
  const source = chunkedReadableStream(checkedInput, recordFailure);
  const reader = binding.api.decompressStream(source).getReader();
  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  const subscription = signal && addAbortListener(signal, onAbort);
  let total = 0;
  try {
    for (;;) {
      throwIfCancelled(OPERATION, signal);
      const { done, value } = await reader.read();
      if (externalFailure !== undefined) throw externalFailure.cause;
      throwIfCancelled(OPERATION, signal);
      if (done) break;
      if (value.length === 0) continue;
      total += value.length;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return err({ kind: "too_large" });
      }
      try {
        await write(value);
      } catch (cause: unknown) {
        recordFailure(cause);
        throw cause;
      }
    }
    return ok(undefined);
  } catch (cause: unknown) {
    const external = externalFailure;
    await reader.cancel().catch(() => {});
    if (external !== undefined) throw external.cause;
    if (cause instanceof AnalysisCancelledError) throw cause;
    if (isAbortOf(cause, signal)) throw cancelledBy(OPERATION, signal);
    if (input.length < 32 || isTruncatedXzError(cause))
      return err({ kind: "truncated" });
    return err({ kind: "malformed", cause });
  } finally {
    subscription?.[Symbol.dispose]();
    reader.releaseLock();
  }
};

export const decodeXz = async (
  input: Uint8Array | XzInputRange,
  limit: number,
  signal?: AbortSignal,
): Promise<Result<Uint8Array, XzDecodeFailure>> => {
  const chunks: Uint8Array[] = [];
  const decoded = await decodeXzInto(
    input,
    limit,
    (chunk) => {
      chunks.push(chunk);
    },
    signal,
  );
  if (!decoded.ok) return decoded;
  return ok(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks));
};

export const compressXz = (bytes: Uint8Array): Buffer => {
  const binding = loadXzBinding();
  if (binding.status !== "ready")
    throw new Error("xz compressor is unavailable on this platform.");
  return binding.api.compressSync(bytes);
};
