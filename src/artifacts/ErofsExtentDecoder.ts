import { inflateRaw } from "node:zlib";
import { promisify } from "node:util";

import { decodeLz4Block } from "../compression/Lz4Block.js";
import { decodeZstandardFrames } from "../domain/compression/zstandardExactFrame.js";
import {
  erofsMalformed,
  erofsUnsupported,
  type ErofsAlgorithm,
} from "../domain/firmware/erofsImage.js";
import type { ErofsExtent } from "../domain/firmware/erofsVolume.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";

const LONGEST_DECODED_BYTES = 12 * 1024 * 1024;

export type ErofsCompressedExtent = Extract<
  ErofsExtent,
  { readonly kind: "compressed" }
>;

const inflate = promisify(inflateRaw);

export const erofsDecoderRefusal = (
  algorithm: ErofsAlgorithm,
  offset: number,
): ParseFailureError<"unsupported"> | undefined =>
  algorithm === "lzma"
    ? erofsUnsupported(
        "The file is compressed with MicroLZMA, which this reader does not decode",
        offset,
        "h_algorithmtype",
      )
    : undefined;

export const decodeErofsExtent = async (
  extent: ErofsCompressedExtent,
  stored: Buffer,
  { blockSize, zeroPadded }: { blockSize: number; zeroPadded: boolean },
  signal: AbortSignal | undefined,
): Promise<Buffer> => {
  const { algorithm, length, offset, partial } = extent;
  const refusal = erofsDecoderRefusal(algorithm, offset);
  if (refusal !== undefined) throw refusal;
  const padded = zeroPadded || algorithm !== "lz4";
  const input = padded
    ? withoutPadding(stored, blockSize - (offset % blockSize), offset)
    : stored;
  if (algorithm === "lz4")
    return decodeLz4Block(input, length, length, signal, {
      prefix: partial || !zeroPadded,
    });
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
