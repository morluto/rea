import { createRequire } from "node:module";
import { inflateRaw } from "node:zlib";
import { promisify } from "node:util";

import { decodeLzma1KnownSize, type Lzma1Codec } from "../compression/Lzma1.js";
import { decodeLz4Block } from "../compression/Lz4Block.js";
import { decodeZstandardFrames } from "../domain/compression/zstandardExactFrame.js";
import {
  erofsMalformed,
  type ErofsAlgorithm,
} from "../domain/firmware/erofsImage.js";
import type { ErofsExtent } from "../domain/firmware/erofsVolume.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";

const LONGEST_DECODED_BYTES = 12 * 1024 * 1024;

export type ErofsCompressedExtent = Extract<
  ErofsExtent,
  { readonly kind: "compressed" }
>;

const inflate = promisify(inflateRaw);
const require = createRequire(import.meta.url);
const MICRO_LZMA_PROPERTIES_LIMIT = 9 * 5 * 5;
const MINIMUM_LZMA_DICTIONARY_BYTES = 4096;

let lzmaCodec: Lzma1Codec | undefined;
const lzma = (): Lzma1Codec =>
  (lzmaCodec ??= require("lzma-purejs") as Lzma1Codec);

const microLzmaStream = (input: Buffer, length: number): Buffer | undefined => {
  const properties = input[0] === undefined ? undefined : input[0] ^ 0xff;
  if (properties === undefined || properties >= MICRO_LZMA_PROPERTIES_LIMIT)
    return undefined;
  const dictionaryBytes = Math.max(MINIMUM_LZMA_DICTIONARY_BYTES, length);
  const alone = Buffer.allocUnsafe(13 + input.length);
  alone[0] = properties;
  alone.writeUInt32LE(dictionaryBytes, 1);
  alone.writeBigUInt64LE(BigInt(length), 5);
  alone[13] = 0;
  input.copy(alone, 14, 1);
  return alone;
};

const decodePartialMicroLzma = (
  alone: Buffer,
  length: number,
  offset: number,
): Buffer => {
  const output = Buffer.allocUnsafe(length);
  let used = 0;
  let position = 0;
  const enough = Symbol("enough MicroLZMA output");
  const inputEnded = Symbol("MicroLZMA input ended");
  try {
    lzma().decompressFile(
      {
        readByte() {
          if (position >= alone.length) throw inputEnded;
          return alone[position++]!;
        },
      },
      {
        writeByte(byte: number) {
          if (used >= length) throw enough;
          output[used++] = byte;
        },
      },
    );
  } catch (cause: unknown) {
    if (cause !== enough && cause !== inputEnded)
      throw undecodable("lzma", offset, errorMessage(cause));
  }
  if (used !== length)
    throw undecodable(
      "lzma",
      offset,
      `decoded ${String(used)} bytes instead of ${String(length)}`,
    );
  return output;
};

const decodeMicroLzma = (
  input: Buffer,
  length: number,
  offset: number,
  partial: boolean,
): Buffer => {
  const alone = microLzmaStream(input, length);
  if (alone === undefined)
    throw undecodable(
      "lzma",
      offset,
      "the stream has no valid MicroLZMA properties",
    );
  if (partial) return decodePartialMicroLzma(alone, length, offset);
  const dictionaryBytes = Math.max(MINIMUM_LZMA_DICTIONARY_BYTES, length);
  let decoded: ReturnType<typeof decodeLzma1KnownSize>;
  try {
    decoded = decodeLzma1KnownSize(lzma(), alone, dictionaryBytes, length);
  } catch (cause: unknown) {
    throw undecodable("lzma", offset, errorMessage(cause));
  }
  if (!decoded.ok) throw undecodable("lzma", offset, decoded.message);
  if (decoded.output.length !== length)
    throw undecodable(
      "lzma",
      offset,
      `decoded ${String(decoded.output.length)} bytes instead of ${String(length)}`,
    );
  return decoded.output;
};

export const decodeErofsExtent = async (
  extent: ErofsCompressedExtent,
  stored: Buffer,
  { blockSize, zeroPadded }: { blockSize: number; zeroPadded: boolean },
  signal: AbortSignal | undefined,
): Promise<Buffer> => {
  const { algorithm, length, offset, partial } = extent;
  const padded = zeroPadded || algorithm !== "lz4";
  const input = padded
    ? withoutPadding(stored, blockSize - (offset % blockSize), offset)
    : stored;
  if (algorithm === "lz4")
    return decodeLz4Block(input, length, length, signal, {
      prefix: partial || !zeroPadded,
    });
  if (algorithm === "lzma")
    return decodeMicroLzma(input, length, offset, partial);
  const output =
    algorithm === "deflate"
      ? await inflated(input, offset)
      : unzstandard(input, offset);
  if (output.length < length || (output.length > length && !partial))
    throw erofsMalformed(
      `the compressed data at byte ${String(offset)} decodes to ${String(output.length)} bytes instead of ${String(length)}`,
      offset,
      algorithm,
    );
  return output.subarray(0, length);
};

const withoutPadding = (
  stored: Buffer,
  firstBlockBytes: number,
  offset: number,
): Buffer => {
  const limit = Math.min(firstBlockBytes, stored.length);
  let start = 0;
  while (start < limit && stored[start] === 0) start += 1;
  if (start === limit)
    throw erofsMalformed(
      `the compressed block at byte ${String(offset)} holds only zeros`,
      offset,
      "compressed_data",
    );
  return stored.subarray(start);
};

const undecodable = (
  algorithm: ErofsAlgorithm,
  offset: number,
  reason: string,
): ParseFailureError<"malformed"> =>
  erofsMalformed(
    `the ${algorithm} data at byte ${String(offset)} cannot be decoded (${reason})`,
    offset,
    algorithm,
  );

const inflated = async (input: Buffer, offset: number): Promise<Buffer> => {
  try {
    return await inflate(input, { maxOutputLength: LONGEST_DECODED_BYTES });
  } catch (cause: unknown) {
    const code = reportedSystemCode(cause);
    if (code === undefined) throw cause;
    throw undecodable("deflate", offset, code);
  }
};

const unzstandard = (input: Buffer, offset: number): Buffer => {
  const decoded = decodeZstandardFrames(input, {
    maxOutputLength: LONGEST_DECODED_BYTES,
  });
  if (!decoded.ok) throw undecodable("zstd", offset, decoded.reason);
  return decoded.bytes;
};
